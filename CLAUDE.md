# debate — notas para trabajar en este repo

Plugin de Claude Code que somete un sujeto —un diseño, un documento, un diff— a un debate
contradictorio contra un modelo de otra familia, bajo un protocolo determinista, y produce
un documento de decisión. El README explica el **qué** y el **por qué**; esto es lo que hace
falta saber para **modificarlo**.

`README.md` es la portada en inglés y `README.es.md` la versión en español. **Son el mismo
documento en dos idiomas: un cambio de contenido va en los dos**, con la misma estructura de
encabezados. Hay un selector de idioma en la primera línea de cada uno.

## Ejecutar

```bash
node bin/debate.mjs doctor          # verifica proveedor y modelo
node --test "test/*.test.mjs"       # 67 tests, sin red ni cuota
                                    # el glob es necesario: node --test test/ falla en Windows
```

Cero dependencias, a propósito: el validador de JSON Schema va vendorizado en
`src/jsonschema.mjs` porque el plugin tiene que correr solo con node, sin `npm install`.
**No agregar dependencias.** Si los esquemas crecen más de lo que soporta ese validador, es
señal de que los esquemas se pusieron demasiado listos.

Para probar sin gastar cuota: `DEBATE_PROVIDER=mock DEBATE_MOCK_SCRIPT=<archivo.json>`.

## Invariantes que no se rompen

Cada uno costó un bug real. Cambiarlos sin entender por qué están es rehacer el error.

1. **Ningún modelo decide si el debate terminó.** La convergencia la calcula `converge()`
   leyendo artefactos. Un loop cuyo criterio de parada evalúa un LLM siempre converge.
2. **Los turnos son inmutables; el estado de las objeciones es un pliegue** (`src/ledger.mjs`).
   De ahí sale gratis que solo el autor pueda cerrar su objeción: un update ajeno no se
   aplica. El diseño original escribía `resolved` encima de un turno viejo, nadie lo
   escribía nunca, y el gate no podía converger jamás.
3. **La ceguera de la ronda 0 viene del orden, no de esconder archivos.** El crítico corre
   antes de que exista nada del autor y su turno queda sellado en `.held.json` —incluida la
   salida cruda del proveedor, que si no filtra la propuesta por el archivo de depuración.
4. **`round`, `author`, `seq` y los ids de objeción los estampa el motor**, nunca el modelo.
5. **Los criterios se congelan con hash y se verifican en cada transición.** Congelar es un
   mecanismo, no una promesa.
6. **Enums y claves del esquema son inglés canónico siempre**; solo la prosa se localiza. El
   validador los compara literalmente.
7. **La cronología nombra roles, nunca modelos.** Hay un test que falla si se filtra un
   nombre de proveedor.
8. **Perdonar lo que es gratis perdonar, ser estricto donde importa.** Backticks alrededor
   de una clave, un `id` que el modelo inventó, un `:L160` en vez de `:160`: se normalizan
   en silencio. Rechazar el turno por eso quema una llamada y no enseña nada.

## Restricciones del entorno que moldean el diseño

- **El prompt viaja como un argumento de línea de comandos.** `agy --print` exige el valor
  en argv —rechaza el flag vacío, así que stdin no es opción— y Windows topea la línea
  completa en 32767 caracteres. De ahí el tope de 26 000 en `prompts.mjs`, que degrada
  descartando propuestas superadas.
- **Los límites de sujeto (16 KB / 600 líneas) tienen que quedar bajo ese techo.** Antes eran
  80 KB y un diff grande pasaba `init` para después hacer imposible cada `turn`.
- **`--json-schema` del proveedor es best-effort, no garantía.** Devuelve payloads que no
  cumplen. El validador propio se queda.
- **Los errores de validación se reinyectan en el prompt de reparación**, así que un error
  verboso puede romper el límite de la línea de comandos. Mantenerlos compactos.

## Ritual de release, obligatorio

**Subir `version` en `.claude-plugin/plugin.json` en cada cambio.** Es la clave de caché:
Claude Code guarda el plugin extraído en `~/.claude-work/plugins/cache/kynetra/kynetra-debate/<versión>/`
y no lo vuelve a extraer si el número no cambió. Sin el bump, `marketplace update` trae el
código al clon y el plugin sigue corriendo el viejo.

La señal de que funcionó: `/plugin marketplace update kynetra` responde
`(1 plugin bumped)`. Después `/reload-plugins`.

Luego commit, `git tag -a vX.Y.Z`, y `git push origin master --follow-tags`.

## Distribución

- Repo: `kynetra/debate-ai`, público, MIT (Kynetra; desarrollado por Oscar M. Benavidez S.).
- El repo **es su propio marketplace**: `.claude-plugin/marketplace.json` con `source: "./"`.
- Instalación a nivel de usuario: `/plugin marketplace add kynetra/debate-ai` y
  `/plugin install kynetra-debate@kynetra`.
- Para un equipo, `enabledPlugins` en el `.claude/settings.json` del proyecto destino.
- Cada persona necesita el CLI de la contraparte instalado y autenticado, con su cuota.

## Estado

Ejercitado contra el proveedor real: `text:` en dos debates de arquitectura que convergieron,
y `diff:` en un code review que convergió. `file:` y `glob:` solo con mock.

**Pendiente:** una segunda contraparte (todo el diseño la contempla, ninguna se probó) ·
`debate repair`, que reconstruiría `state.json` desde los turnos y el bus: los ingredientes
están (`readTurns`, `busRead`), el comando no, y el README dice explícitamente que todavía no
existe · ejercitar `file:` y `glob:` contra el proveedor real.

## Cómo se trabaja acá

Cuando algo se rompe en uso real, el arreglo lleva **test de regresión con un comentario que
explica cómo se descubrió**. La mitad del valor de este repo está en esos comentarios: son la
diferencia entre un invariante y una línea que alguien borra el mes que viene por parecerle
redundante.
