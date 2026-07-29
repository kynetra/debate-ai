# debate

[English](README.md) · **Español**

Somete cualquier sujeto —un diseño, un documento, un diff— a un debate contradictorio
entre dos modelos de familias distintas, bajo un protocolo determinista, y produce un
documento de decisión con las objeciones y su resolución.

> **Estado: v0.1.3 — funciona, poco rodaje.** Tres debates reales convergieron contra
> Gemini 3.1 Pro vía Antigravity CLI: una decisión de arquitectura de pagos en .NET, una de
> sincronización offline en Flutter, y un code review del código de cronología de este mismo
> repo. 67 tests, sin dependencias, instalado y verificado como plugin.
>
> Lo que todavía no tiene es kilometraje. **Una sola contraparte probada** (`agy`). Los
> sujetos `file:` y `glob:` solo se ejercitaron contra el proveedor mock. Y usarlo en serio
> encontró 12 defectos en dos sesiones —cada uno arreglado con test de regresión— así que
> asumí que quedan más: si algo falla, lo más probable es que sea en un camino que nadie
> recorrió todavía.

---

## El problema

Pedirle a un modelo que revise su propia propuesta no sirve: si le pasás tu diseño y le
preguntás si es bueno, te dice que sí. Poner dos modelos a "debatir" sin estructura no
sirve tampoco: convergen educadamente en tres turnos y te devuelven un consenso
fabricado que no vale más que la respuesta de uno solo.

`debate` ataca las dos cosas con la misma idea: **sacar del modelo todas las decisiones
que un modelo no debería tomar.**

| Determinista (el motor) | Probabilístico (los modelos) |
|---|---|
| Transiciones de estado y número de ronda | Contenido de propuestas y objeciones |
| Cortes duros: rondas, presupuesto, timeout | Ponderación cualitativa de criterios |
| Validación de esquema de cada turno | Investigación y búsqueda de evidencia |
| Admisibilidad de cada objeción | Redacción del documento |
| Condición de convergencia | — |
| Aritmética del puntaje | — |

**Ningún modelo decide si el debate terminó.** Eso lo decide el motor leyendo los
artefactos en disco. Un loop que siempre converge está roto, y un loop cuyo criterio de
parada lo evalúa un LLM siempre converge.

---

## Cómo funciona

Dos formas de debate. El motor no conoce ningún dominio: no sabe qué es una decisión de
arquitectura, ni un code review, ni un documento de proceso.

| Forma | Cuándo | Ronda 0 |
|---|---|---|
| `produce` | no existe artefacto, hay que crearlo | ambos proponen **a ciegas** y se converge |
| `validate` | ya hay algo sobre la mesa | el crítico lo ataca, el autor defiende o enmienda |

El sujeto es simplemente material, y lo único que varía es cómo se recoge —
`text:`, `file:`, `diff:`, `glob:`. Recogerlo es determinista: lo hace el motor, no un
modelo.

```
              produce                         validate
              ───────                         ────────
                init ─────────────────────────── init
                  │                               │
                  ▼        (context.md)           ▼
            criteria_frozen                 criteria_frozen
                  │                               │
      blind ──────▼                               │
               sealed    ← r0 del crítico,        │
                  │        sellada                │
     submit ──────▼                               │
              revealed   ← se libera              │
                  │                               │
                  └──────────────┬────────────────┘
                                 ▼
        ┌──────────────▶ awaiting_critic
        │                        │ turn
   submit                        ▼
        └───────────────  awaiting_author
                                 │ close
                                 ▼
                              closed
```

Cada subcomando es una transición: lee el estado del disco, verifica que sea legal, hace
su trabajo, escribe y termina. Un comando en un estado ilegal falla sin efecto. No hay
loop, no hay proceso de fondo, no hay memoria fuera de los archivos.

### La ronda 0 a ciegas

En `produce`, el crítico genera su propuesta **sin ver la del autor**, leyendo solo el
contexto. Sin esto hay anclaje y el debate es teatro.

La ceguera es bidireccional y no depende de esconder archivos, sino del orden: el crítico
corre primero, cuando en disco todavía no existe nada del autor; su salida queda
**sellada** hasta que el autor entrega la suya. Recién ahí se revela.

Efecto secundario, y es el más útil: **los puntos donde las dos propuestas ciegas difieren
son el mapa exacto de lo que hay que decidir.** Donde coinciden, no hay debate que tener.

### Admisibilidad de objeciones

La aplica el validador, no la buena voluntad del modelo. Una objeción marcada como
`blocker` que no cumpla la política **se degrada automáticamente a `minor`** y queda
marcada en el documento final.

| Política | Una objeción es admisible si trae | Se usa para |
|---|---|---|
| `external` | `evidence_url` + `real_world_use` + `alternative` | cuando solo vale evidencia del mundo real |
| `local` | `location` (`file.ext`, opcionalmente `:línea`) + `failure_scenario` + `alternative` | revisar código o un diff |
| `both` | al menos una de las dos | **default** para diseños y documentos |

`external` es lo que convierte "mejores prácticas" genéricas en argumentos verificables:
hay que nombrar una organización o un proyecto que lo corra en producción. **Nadie puede
bloquear con retórica.**

Aun así, `both` es el default para debates de diseño, y la razón salió de un debate real.
Bajo `external` un blocker exige una URL — pero una objeción estructural sobre código
(*"este puerto filtra el framework web al dominio"*) es un hecho verificable que no vive
en ningún blog. Exigir un enlace ahí mata argumentos correctos junto con la palabrería.
`both` sigue exigiendo fundamento: evidencia externa **o** un fallo localizado. Lo que no
exige es un hipervínculo.

### Ciclo de vida de las objeciones

Los turnos son inmutables. El estado de cada objeción no es un campo que se sobrescribe:
es un **pliegue** sobre los turnos en orden cronológico. Quien levantó una objeción la
cierra emitiendo un `objection_update` en un turno posterior.

Un update sobre una objeción ajena se descarta en el pliegue. **Solo el autor puede cerrar
la suya** — y no porque el prompt lo pida, sino porque el algoritmo lo ignora.

### Convergencia

Se marca `agreed` solo si se cumplen las tres:

1. Último turno del autor con `verdict: agree`
2. Último turno del crítico con `verdict: agree`
3. Cero objeciones `blocker` abiertas según el pliegue

Cualquier otra cosa es `escalated`. **No hay ruta de código que produzca acuerdo
silencioso.** Al agotarse las rondas con blockers abiertos no se fuerza el consenso: se
registran las posiciones enfrentadas y decide un humano.

---

## Criterios congelados

Es el concepto central. Una lista explícita y ponderada de **qué significa "mejor" para
esta decisión concreta**, escrita **antes de que exista ninguna propuesta**, e inmutable
durante el resto del run.

```markdown
## Restricciones (pasa / no pasa)
- Cumple PCI-DSS SAQ-A
- No introduce un bus de mensajes nuevo

## Criterios (suman 100)
- Coste de agregar la 2ª pasarela               30
- Blast radius de un fallo en producción        25
- Fit con el stack actual                       20
- Mantenibilidad por un dev sin contexto de PSP 15
- Coste operativo a 2 años                      10
```

### Por qué existen

**1. Sin criterios, "la mejor opción" no está definida.** Dos modelos optimizan cosas
distintas sin decírtelo — uno elegancia, otro time-to-market — y su desacuerdo es
irresoluble porque no están midiendo lo mismo. El debate deriva a estética y gana el que
escribe más lindo.

**2. Los criterios escritos *después* se acomodan a la respuesta.** Este es el motivo de
fondo. Si podés editarlos una vez que las propuestas están sobre la mesa, los vas a
inclinar —sin querer— hacia la que ya te gustaba. Es correr el arco después del tiro.
Congelarlos antes es el único mecanismo que lo impide, y es prestado de una idea que
funciona: el **preregistro** en investigación, donde declarás qué vas a medir antes de
mirar los datos, precisamente porque después es demasiado tarde para ser imparcial.

**3. Convierten un desacuerdo difuso en uno tratable.** Sin pesos, "no estoy de acuerdo"
no lleva a ningún lado. Con pesos: *"yo pongo reversibilidad por encima de coste operativo
y vos no"*. Eso es una discusión que se puede tener y que un humano arbitra en treinta
segundos.

**4. Son la mitad de la respuesta que vas a buscar dentro de dos años.** El documento no
dice solo qué se decidió: dice **contra qué se estaba optimizando**. Muchas decisiones que
hoy parecen malas fueron correctas bajo criterios que ya no valen. Sin los criterios
registrados no podés distinguir "nos equivocamos" de "cambió el contexto", y son cosas muy
distintas.

### Restricciones ≠ criterios

|  | Qué es | Cómo se evalúa | Si falla |
|---|---|---|---|
| **Restricción** | requisito duro | pasa / no pasa | **blocker automático** |
| **Criterio** | compensación | 0–10 × peso | baja el puntaje |

*"Debe cumplir PCI-DSS"* no es un criterio con peso 25 — no existe cumplir PCI al 60%. Es
una restricción, y una propuesta que la viola no "puntúa bajo": queda descalificada. Si la
metés como criterio ponderado, una propuesta ilegal puede ganar compensando en las otras
filas.

### Qué es un buen criterio

**Nombra una consecuencia, no una técnica.**
✅ *"Coste de agregar la 2ª pasarela"*
❌ *"Grado de desacoplamiento vía inversión de dependencias"* — eso no es un criterio, es
la respuesta disfrazada de pregunta. Ya decidiste, y el debate es una formalidad.

**Discrimina.** Si todas las opciones puntúan parecido, no es un criterio: es una
restricción o un adorno. *"Mantenibilidad"* a secas no discrimina; *"mantenible por un dev
sin experiencia previa en pasarelas de pago"* sí.

**Es observable.** Otra persona debería poder puntuarlo y llegar más o menos a lo mismo.

**Son cuatro a seis.** Con doce criterios de ocho puntos cada uno ninguno domina y los
pesos dejan de significar algo. La escasez es lo que los hace decir la verdad.

### Sobre los pesos y el puntaje

Que sumen 100 no es burocracia: fuerza la conversación real. Subir uno obliga a bajar
otro, y ahí descubrís qué te importa de verdad.

Ahora, con honestidad sobre el número final: **el puntaje ponderado no es una medición.**
Cada lado puntúa 0–10 por criterio, el motor multiplica por los pesos —la aritmética es
determinista, ningún modelo la hace— y sale un total. Ese total **no decide nada**.

Su valor está en los **deltas**: donde los dos lados puntúan la *misma* opción muy
distinto, ahí está el desacuerdo real, localizado en un criterio con nombre en vez de
flotando en tres párrafos de prosa. **Es un localizador de desacuerdos, no un juez.**

### Qué significa "congelado" en la práctica

No es una promesa, es un mecanismo:

1. Al congelar se calcula el **hash de `context.md`** y queda en `state.json`.
2. El hash se verifica en cada transición. Si el archivo cambió, **el run se niega a
   continuar**.
3. Ambos lados reciben el **texto idéntico** de los criterios, en cada prompt.
4. Ningún modelo puede proponer cambiarlos a mitad de camino.

### El escape

Congelar no puede significar *"seguí midiendo con la regla equivocada"*. A veces el debate
revela que los criterios estaban mal — que te olvidaste de PCI. Un modelo puede levantar
un **`criteria_challenge`**, y eso no es una objeción más: **aborta el run** con estado
`criteria_rejected`. No se pliega al debate, no se negocia, no se parchea.

Para corregir los criterios hay que **tirar el debate y volver a empezar.**

Es deliberado. Cambiar el criterio nunca es imposible, pero siempre es caro y siempre
queda visible. Si fuera barato sería la puerta trasera por la que vuelve exactamente el
problema #2. Y como un debate son tres llamadas y diez minutos, el costo es real pero
asumible.

### Quién los escribe

En `produce`, el autor los redacta a partir del sujeto y del repositorio, y **te los
muestra para que los confirmes o los edites**. Ese momento es el punto de no retorno.
En `validate` se congelan solos y quedan impresos en la salida: si optimizó por lo
equivocado, lo ves en el documento y relanzás.

---

## Qué produce

Al cerrar, dos artefactos:

- **`decision.md`** — legible. Sujeto, criterios con sus pesos, posición final de cada
  lado, puntaje ponderado, y la tabla completa de objeciones **incluidas las descartadas y
  por qué**. Si escaló, las posiciones enfrentadas sin resolver.
- **`result.json`** — para el proceso que venga después, que no debería tener que parsear
  markdown.

El motor sale con **0 si `agreed` y 2 si `escalated`**, para encadenarlo sin leer nada.

El output real no es el debate: es **la tabla de objeciones descartadas y su motivo**. Eso
es lo que responde la pregunta de dentro de dos años, cuando alguien quiera saber por qué
no se usó la opción obvia. Por eso el documento se genera siempre, incluso sin acuerdo.

---

## Persistencia

Dos cosas distintas que no hay que confundir:

| | Qué es | Dónde | Vida |
|---|---|---|---|
| **Estado de trabajo** | `state.json`, turnos, log, prompts, salidas crudas | `.debate/<slug>/` | desechable |
| **Salida** | `decision.md`, `result.json` | ahí mismo, o donde digas con `--out` | tuya |

```
.debate/<slug>/
  state.json        nodo actual + contadores. Solo lo escribe el motor
  context.md        criterios congelados. Se escribe una vez
  subject/          el sujeto materializado — snapshot tomado en init
  .held/            salida sellada de la ronda 0 (solo en produce)
  rounds/
    r0-critic.json  turnos. Inmutables una vez escritos
    r0-author.json
    *.prompt.md     lo que se le mandó al crítico, textual
    *.raw           lo que devolvió, sin tocar
  bus.jsonl         log append-only de transiciones
  decision.md       ┐ solo al cerrar
  result.json       ┘
```

**El sujeto se congela en `init`.** Para `diff:` se guarda un snapshot: seguís commiteando
durante el debate y el debate sigue siendo contra lo mismo. Sin esto, el crítico objeta en
la ronda 1 un código que en la ronda 2 ya no existe, y nada de lo que dijo es verificable.

**`state.json` es una caché, no la verdad.** La verdad son los turnos y el log, y todo lo
que hay en `state.json` se deriva de ellos. Derivarlo es manual por ahora: `debate repair`
todavía no existe. Lo que sí funciona: si se cae la sesión en la ronda 2, `debate status`
te dice el estado exacto y cuál es el comando siguiente.

`init` sobre un slug existente **borra el directorio y arranca limpio**, sin archivar nada
— salvo que haya un debate a medio terminar, único caso en que pregunta. Nada se commitea
por defecto: `.debate/` se autoignora y `decision.md` se borra con `rm` cuando ya lo
consumiste.

---

## Instalación

Desde Claude Code:

```
/plugin marketplace add kynetra/debate-ai
/plugin install kynetra-debate@kynetra
```

Para probarlo sin publicar nada, el marketplace acepta una ruta local:

```
/plugin marketplace add /ruta/a/debate-ai
/plugin install kynetra-debate@kynetra
```

Nivel de usuario: se instala una vez y existe en todos tus proyectos. El motor va
vendorizado dentro del plugin — **sin `npm install`, sin dependencias, sin binario global,
sin PATH**. Lo único por proyecto es lo que genera.

### Requisitos

- **Node 22 o superior** (usa `fs.globSync`).
- **El CLI de la contraparte instalado, en el PATH y autenticado.** Con el adaptador por
  defecto eso es [Antigravity CLI](https://antigravity.google) (`agy`). No hay nada que
  configurar en el proyecto: alcanza con que `agy models` responda y que el modelo
  configurado aparezca en esa lista.
- **Git**, solo para `--source diff:`.

La cuota del proveedor es de cada quien. Un debate consume tres llamadas en el camino
feliz y seis como techo, así que al repartirlo en un equipo **cada persona necesita su
propia instalación autenticada** — el plugin no puede resolverlo por ellos.

El motor invoca siempre a la contraparte con `--mode plan`, de modo que **no puede escribir
en tu repositorio** aunque reciba acceso de lectura para poder fundamentar sus objeciones.

Comprobá la instalación con:

```
node "${CLAUDE_PLUGIN_ROOT}/bin/debate.mjs" doctor
```

## Uso

No hay comandos que aprender. Le decís a Claude Code lo que necesitás:

> *"necesito decidir cómo implementar pagos en .NET, desacoplado de la pasarela"*
> *"revisá los cambios de esta rama antes de que abra el PR"*
> *"validá `docs/proceso-onboarding.md`"*

La forma, el sujeto y la política de evidencia se infieren. Solo se te pregunta cuando la
ambigüedad es de fondo — *"¿reviso el código de pagos que ya existe, o propongo un
rediseño?"* — nunca por sintaxis.

Los flags existen y son estables, porque son el contrato del motor: es lo que hace un run
reproducible, testeable y llamable desde CI sin un humano delante.

### Configuración

No hace falta configurar nada para correr: cada perilla tiene default. La precedencia es
**defaults → `debate.config.json` en la raíz del proyecto → entorno → flags de línea de
comandos**, y gana el último. Una clave desconocida en el archivo es un error, no algo que
se ignora en silencio — un typo en un presupuesto o en un tope de rondas es justo de lo que
uno se entera demasiado tarde.

| Clave | Default | Entorno | Flag |
|---|---|---|---|
| `home` | `.debate` | `DEBATE_HOME` | `--home` |
| `provider` | `agy` | `DEBATE_PROVIDER` | `--provider` |
| `model` | `gemini-3.1-pro-high` | `DEBATE_MODEL` | `--model` |
| `effort` | `high` | `DEBATE_EFFORT` | — |
| `timeout` | `5m` por llamada — `90s`, `5m`, `1h` | `DEBATE_TIMEOUT` | — |
| `max_rounds` | `3` | `DEBATE_MAX_ROUNDS` | `--rounds` |
| `budget` | `6` llamadas al proveedor, tope duro | `DEBATE_BUDGET` | `--budget` |
| `max_repairs` | `1` reintento cuando un payload no valida | — | — |
| `output_language` | `auto`, que lee el idioma de `context.md` — `es` o `en` para forzarlo | `DEBATE_LANG` | `--lang` |
| `subject_max_bytes` | `16000` | — | — |
| `subject_max_lines` | `600` | — | — |

Subir los límites del sujeto casi siempre es el movimiento equivocado: el sujeto viaja
dentro de cada prompt, y un prompt tiene que caber en un solo argumento de línea de
comandos. Lo que hay que hacer es acotar el sujeto.

El resto son flags de un run, no configuración, porque describen un debate concreto:

| Flag | Dónde | Qué hace |
|---|---|---|
| `--shape produce\|validate` | `init` | qué forma de debate |
| `--source text:\|file:\|diff:\|glob:` | `init` | cómo se recoge el sujeto |
| `--evidence external\|local\|both` | `init` | pisa la política inferida del sujeto |
| `--slug <nombre>` | cualquiera | nombra el run; si no, se deriva del sujeto, y los comandos siguientes leen `.debate/.current` |
| `--force` | `init` | borra un run a medio terminar sin preguntar |
| `--out <ruta>` | `init` | dónde escribe `close` el `decision.md` — se da en `init` y queda registrado, no se le pasa a `close` |

Para ejercitar el protocolo sin gastar cuota, apuntá el motor al proveedor mock y a un
script con los turnos del crítico en orden:

```bash
DEBATE_PROVIDER=mock DEBATE_MOCK_SCRIPT=./script.json node bin/debate.mjs turn
```

---

## Limitación honesta

La contraparte no es un par idéntico. Su valor está en el **recall de objeciones**:
encuentra agujeros que el autor no se iba a hacer solo, porque viene de otro corpus y
otros sesgos. **No es un juez.** La ponderación final y la firma del documento siguen
siendo tuyas.

Y no pongas del otro lado un modelo de la misma familia para "nivelar": sería la misma
familia discutiendo consigo misma. La diversidad de familia es todo el punto.
