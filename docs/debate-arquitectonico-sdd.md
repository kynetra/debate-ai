# Debate arquitectónico Claude Code ↔ Antigravity CLI

Diseño e implementación de un gate de decisión arquitectónica para el pipeline SDD de `svp-specs`.

**Objetivo:** que dos modelos de familias distintas (Opus 5 vía Claude Code, Gemini 3.1 Pro vía `agy`) debatan una decisión arquitectónica bajo un protocolo determinista, y produzcan un ADR con las objeciones y su resolución.

---

## 1. Principio de diseño: dónde va el determinismo

La mezcla probabilística/determinista no es un adorno, es la línea que hace que esto sea auditable:

| Determinista (script) | Probabilístico (modelos) |
|---|---|
| Transiciones de estado y número de ronda | Contenido de propuestas y objeciones |
| Cortes duros: rondas, presupuesto, timeout | Ponderación cualitativa de criterios |
| Validación de esquema de cada turno | Investigación y búsqueda de evidencia |
| Condición de convergencia | Redacción del ADR |
| Qué archivos se escriben y dónde | — |

**Regla:** ningún modelo decide si el debate terminó. Eso lo decide `debate.sh` evaluando los artefactos. Un loop que siempre converge está roto, y un loop cuyo criterio de parada lo evalúa un LLM siempre converge.

### 1.1 Por qué el script NO es un `while`

Uno de los dos debatientes **es el proceso que ejecuta el script**. Claude Code no puede esperarse a sí mismo dentro de un bucle bash. Por eso `debate.sh` es una **máquina de estados dirigida por subcomandos**, no un loop autónomo:

```
init → blind → submit → turn → submit → turn → ... → close
       (agy)   (claude)  (agy)  (claude)  (agy)
```

El estado vive en `state.json` en disco, no en el contexto del modelo. Si la sesión de Claude Code se cae en la ronda 2, `debate.sh status` reconstruye exactamente dónde iba.

---

## 2. Protocolo

### 2.1 Ronda 0 a ciegas

`agy` genera su propia propuesta **sin ver la de Claude**, leyendo únicamente `context.md`. Sin esto hay anclaje y el debate es teatro: si le pasas tu propuesta y le preguntas si es buena, te dice que sí.

El script hace cumplir esto: `blind` falla si ya existe `r0-claude.json`.

### 2.2 Criterios congelados

`context.md` define los criterios **con pesos** antes de la ronda 1, y no se pueden cambiar a mitad. Sin criterios explícitos, "la mejor opción" es indefinible y el debate deriva a estética.

```markdown
## Criterios de decisión (suma 100)
- Reversibilidad / coste de deshacer      30
- Blast radius si falla en producción     25
- Fit con el stack actual                 20
- Coste operativo a 2 años                15
- Mantenibilidad por otro dev             10
```

### 2.3 Reglas de admisión de objeciones

Aplicadas por el validador, no por buena voluntad del modelo:

- Objeción sin `alternative` concreta → **no cuenta como blocker**.
- Objeción sin `evidence_url` **y** `real_world_use` (organización o proyecto OSS que lo corra en producción) → **se descarta**. Esto es lo que convierte "mejores prácticas" genéricas en argumentos verificables, y es la razón de usar un modelo con búsqueda web del otro lado.
- Máximo 3 rondas. Al agotarse con blockers abiertos: **no se fuerza consenso**, se escala al humano y el ADR registra las posiciones enfrentadas (disagree & commit).

### 2.4 Convergencia

`close` marca `agreed` solo si se cumplen las tres:

1. Último turno de Claude con `verdict: agree`
2. Último turno de `agy` con `verdict: agree`
3. Cero objeciones `severity: blocker` sin `resolved: true`

Cualquier otra cosa es `escalated`. No hay ruta de código que produzca acuerdo silencioso.

---

## 3. Estructura en disco

```
svp-specs/skills/architecture-debate/
  SKILL.md
  scripts/
    debate.sh
  templates/
    context.md
    prompt-blind.md
    prompt-critique.md
    prompt-verdict.md
    adr.md
  schema/
    turn.json

# Generado por ejecución:
.agent/debate/<slug>/
  state.json              # estado de la máquina — fuente de verdad
  context.md              # criterios congelados
  bus.jsonl               # log append-only, auditoría
  rounds/
    r0-agy.json           # propuesta ciega
    r0-claude.json        # propuesta de Claude
    r1-agy.json           # crítica
    r1-claude.json        # réplica
    r2-agy.json
    ...
    *.raw                 # salida cruda de agy, para depurar
  decision.md             # ADR — se commitea junto al spec
```

`bus.jsonl` es solo el log (`{ts, from, round, type, ref, verdict}`). Los payloads viven en `rounds/` y se referencian por `ref`. El append con `O_APPEND` es atómico en POSIX, así que no hace falta locking.

---

## 4. Esquema de turno

`schema/turn.json` — ambos lados producen la misma forma:

```json
{
  "round": 1,
  "role": "proposal | critique | rebuttal | verdict",
  "author": "claude | agy",
  "verdict": "agree | partial | disagree",
  "summary": "2-3 frases, la posición en una línea",
  "objections": [
    {
      "id": "OBJ-1",
      "claim": "El outbox con polling a 500ms no aguanta el pico de validación",
      "severity": "blocker | major | minor",
      "evidence_url": "https://...",
      "real_world_use": "Shopify describe este patrón en su postmortem de 2024",
      "alternative": "CDC con Debezium sobre el WAL en vez de polling",
      "resolved": false
    }
  ],
  "concessions": ["OBJ-3 es válida, ajusto la propuesta"],
  "scored": { "reversibilidad": 7, "blast_radius": 4 },
  "open_questions": []
}
```

---

## 5. `debate.sh`

```bash
#!/usr/bin/env bash
# debate.sh — gate de debate arquitectónico determinista (Claude Code <-> agy)
# Uso: debate.sh <init|blind|submit|turn|status|close> [args]
set -euo pipefail

# ─────────────────────────────── configuración ───────────────────────────────
MODEL="${DEBATE_MODEL:-Gemini 3.1 Pro (High)}"
MAX_ROUNDS="${DEBATE_MAX_ROUNDS:-3}"
BUDGET="${DEBATE_BUDGET:-6}"          # llamadas máximas a agy por debate
TIMEOUT="${DEBATE_TIMEOUT:-3m}"
REPO="${DEBATE_REPO:-$PWD}"
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEBATE_HOME=".agent/debate"

die() { echo "ERROR: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "falta la dependencia: $1"; }
need jq; need agy

# ────────────────────────────── estado ──────────────────────────────
slug_of()  { echo "$1" | sed 's|.*/||; s|\.md$||; s|[^a-zA-Z0-9_-]|-|g'; }
state()    { jq -r "$1" "$D/state.json"; }
set_state() { local tmp; tmp="$(mktemp)"; jq "$2" "$D/state.json" > "$tmp"; mv "$tmp" "$D/state.json"; }

load() {
  SLUG="${1:-$(cat "$DEBATE_HOME/.current" 2>/dev/null || true)}"
  [[ -n "$SLUG" ]] || die "no hay debate activo; corré 'debate.sh init <spec.md>'"
  D="$DEBATE_HOME/$SLUG"
  [[ -f "$D/state.json" ]] || die "debate '$SLUG' no inicializado"
}

bus() {  # bus <from> <type> <ref> <verdict>
  jq -cn --arg ts "$(date -Is)" --arg from "$1" --arg type "$2" \
        --arg ref "$3" --arg v "${4:-}" --argjson r "$(state .round)" \
        '{ts:$ts, from:$from, round:$r, type:$type, ref:$ref, verdict:$v}' \
    >> "$D/bus.jsonl"
}

# ────────────────────────────── validación ──────────────────────────────
validate_turn() {
  local f="$1"
  jq -e '
    (.round|type=="number") and
    (.role|type=="string") and
    (["agree","partial","disagree"] | index(.verdict)) and
    (.objections|type=="array") and
    (.summary|type=="string" and length>0)
  ' "$f" >/dev/null || die "turno inválido contra el esquema: $f"

  # Regla: blocker sin alternativa o sin evidencia se degrada a minor.
  local tmp; tmp="$(mktemp)"
  jq '.objections |= map(
        if .severity=="blocker" and
           ((.alternative // "")=="" or (.evidence_url // "")=="" or (.real_world_use // "")=="")
        then .severity="minor" | .demoted_by_validator=true
        else . end)' "$f" > "$tmp"
  mv "$tmp" "$f"
}

open_blockers() {
  jq -s '[.[].objections[]? | select(.severity=="blocker" and (.resolved != true))] | length' \
     "$D"/rounds/*.json 2>/dev/null || echo 0
}

# ────────────────────────────── invocación de agy ──────────────────────────────
run_agy() {  # run_agy <prompt_file> <out_json>
  local prompt_file="$1" out="$2" used
  used="$(state .calls_used)"
  (( used < BUDGET )) || die "presupuesto agotado ($BUDGET llamadas). Cerrá con 'close' o subí DEBATE_BUDGET."

  # --mode plan: el crítico NO escribe en el repo. Un revisor que puede
  # editar lo que revisa deja de ser un revisor.
  local -a cmd=( agy --model "$MODEL" --add-dir "$REPO" --mode plan
                 --print-timeout "$TIMEOUT" -p "$(cat "$prompt_file")" )

  if [[ "${DEBATE_PTY:-1}" == "1" ]]; then
    # Workaround del bug de stdout en no-TTY (issues #76 y #318 de agy).
    script -qec "$(printf '%q ' "${cmd[@]}")" /dev/null > "$out.raw" || true
  else
    "${cmd[@]}" > "$out.raw" || true
  fi

  set_state . '.calls_used += 1'
  [[ -s "$out.raw" ]] || die "agy devolvió vacío. Probá DEBATE_PTY=0/1 y verificá 'agy models'."
  extract_json "$out.raw" > "$out"
  validate_turn "$out"
}

extract_json() {  # último bloque ```json ... ``` o el archivo entero si ya es JSON
  local f="$1"
  if jq -e . "$f" >/dev/null 2>&1; then cat "$f"; return; fi
  awk '/^```json/{c=""; f=1; next} /^```/{if(f){last=c; f=0}} f{c=c $0 "\n"} END{printf "%s", last}' "$f" \
    | jq -e . 2>/dev/null || die "no se pudo extraer JSON de $f (revisá el .raw)"
}

render() {  # render <template> — sustituye {{VARS}} del entorno
  sed -e "s|{{CONTEXT}}|$(sed 's/[&|]/\\&/g' "$D/context.md" | tr '\n' '\001' | sed 's/\001/\\n/g')|" \
      -e "s|{{ROUND}}|$(state .round)|" \
      -e "s|{{DEBATE_DIR}}|$D|" "$1"
}

# ────────────────────────────── subcomandos ──────────────────────────────
cmd_init() {
  local spec="${1:?uso: debate.sh init <ruta-al-spec.md>}"
  [[ -f "$spec" ]] || die "no existe el spec: $spec"
  SLUG="$(slug_of "$spec")"; D="$DEBATE_HOME/$SLUG"
  [[ -d "$D" ]] && die "ya existe un debate para '$SLUG'. Borralo o usá otro spec."

  mkdir -p "$D/rounds"
  cp "$SKILL_DIR/templates/context.md" "$D/context.md"
  : > "$D/bus.jsonl"
  jq -n --arg slug "$SLUG" --arg spec "$spec" --arg model "$MODEL" \
        --argjson max "$MAX_ROUNDS" --argjson budget "$BUDGET" \
        '{slug:$slug, spec:$spec, model:$model, round:0, phase:"init",
          calls_used:0, max_rounds:$max, budget:$budget, status:"open"}' \
    > "$D/state.json"
  echo "$SLUG" > "$DEBATE_HOME/.current"

  echo "Debate '$SLUG' inicializado."
  echo "SIGUIENTE: completá los criterios con pesos en $D/context.md y corré 'debate.sh blind'."
  echo "NO escribas tu propuesta todavía — la ronda 0 es a ciegas."
}

cmd_blind() {
  load
  [[ "$(state .phase)" == "init" ]] || die "'blind' solo corre una vez, al inicio"
  [[ -f "$D/rounds/r0-claude.json" ]] && die "ya existe tu propuesta: la ronda 0 dejó de ser ciega. Abortado."
  grep -q '[0-9]' "$D/context.md" || die "context.md no tiene criterios con pesos"

  render "$SKILL_DIR/templates/prompt-blind.md" > "$D/rounds/r0-prompt.md"
  run_agy "$D/rounds/r0-prompt.md" "$D/rounds/r0-agy.json"
  bus agy proposal "rounds/r0-agy.json" "$(jq -r .verdict "$D/rounds/r0-agy.json")"
  set_state . '.phase="blind_done"'

  echo "Propuesta ciega de agy en $D/rounds/r0-agy.json"
  echo "SIGUIENTE: escribí tu propuesta y registrala con 'debate.sh submit <archivo.json>'."
}

cmd_submit() {  # turno de Claude
  load
  local f="${1:?uso: debate.sh submit <archivo.json>}"
  [[ -f "$f" ]] || die "no existe: $f"
  validate_turn "$f"
  local r; r="$(state .round)"
  cp "$f" "$D/rounds/r$r-claude.json"
  bus claude "$(jq -r .role "$f")" "rounds/r$r-claude.json" "$(jq -r .verdict "$f")"
  set_state . '.phase="claude_submitted"'
  echo "Turno de Claude registrado (ronda $r). SIGUIENTE: 'debate.sh turn'."
}

cmd_turn() {  # turno de agy
  load
  [[ "$(state .phase)" =~ ^(blind_done|claude_submitted)$ ]] \
    || die "no es el turno de agy (phase=$(state .phase))"

  local r; r=$(( $(state .round) + 1 ))
  if (( r > $(state .max_rounds) )); then
    echo "Límite de $(state .max_rounds) rondas alcanzado. Corré 'debate.sh close'."; exit 0
  fi
  set_state . ".round = $r"

  render "$SKILL_DIR/templates/prompt-critique.md" > "$D/rounds/r$r-prompt.md"
  run_agy "$D/rounds/r$r-prompt.md" "$D/rounds/r$r-agy.json"
  bus agy critique "rounds/r$r-agy.json" "$(jq -r .verdict "$D/rounds/r$r-agy.json")"
  set_state . '.phase="agy_responded"'

  jq -r '"veredicto: \(.verdict)\nresumen: \(.summary)\nobjeciones: \(.objections|length)"' \
     "$D/rounds/r$r-agy.json"
  echo "SIGUIENTE: respondé con 'debate.sh submit', o cerrá con 'debate.sh close'."
}

cmd_status() {
  load
  jq -r '"debate:    \(.slug)
spec:      \(.spec)
modelo:    \(.model)
ronda:     \(.round)/\(.max_rounds)
fase:      \(.phase)
llamadas:  \(.calls_used)/\(.budget)
estado:    \(.status)"' "$D/state.json"
  echo "blockers abiertos: $(open_blockers)"
}

cmd_close() {
  load
  local r blockers va vc status
  r="$(state .round)"; blockers="$(open_blockers)"
  va="$(jq -r .verdict "$D/rounds/r$r-agy.json" 2>/dev/null || echo missing)"
  vc="$(jq -r .verdict "$D/rounds/r$r-claude.json" 2>/dev/null || echo missing)"

  if [[ "$va" == "agree" && "$vc" == "agree" && "$blockers" -eq 0 ]]; then
    status="agreed"
  else
    status="escalated"
  fi
  set_state . ".status=\"$status\""

  {
    echo "# ADR — $(state .slug)"
    echo
    echo "- **Spec:** $(state .spec)"
    echo "- **Estado:** $status"
    echo "- **Rondas:** $r/$(state .max_rounds)   **Modelo contraparte:** $(state .model)"
    echo "- **Fecha:** $(date -I)"
    echo
    echo "## Criterios"; echo; cat "$D/context.md"
    echo; echo "## Posición final"
    echo; echo "### Claude"; jq -r '.summary' "$D/rounds/r$r-claude.json" 2>/dev/null || echo "(sin turno final)"
    echo; echo "### agy"; jq -r '.summary' "$D/rounds/r$r-agy.json" 2>/dev/null || echo "(sin turno final)"
    echo; echo "## Objeciones y resolución"; echo
    echo "| ID | Severidad | Objeción | Alternativa | Evidencia | Resuelta |"
    echo "|---|---|---|---|---|---|"
    jq -rs '[.[].objections[]?] | .[] |
      "| \(.id) | \(.severity)\(if .demoted_by_validator then " ⤓" else "" end) | \(.claim) | \(.alternative // "—") | \(.evidence_url // "—") | \(if .resolved then "sí" else "**NO**" end) |"' \
      "$D"/rounds/*.json
    echo
    if [[ "$status" == "escalated" ]]; then
      echo "## ⚠ Requiere decisión humana"
      echo
      echo "El debate cerró sin convergencia ($blockers blocker(s) abiertos). Las posiciones"
      echo "enfrentadas quedan arriba. Registrá aquí la decisión y su justificación antes de"
      echo "cerrar la fase de diseño."
    fi
    echo; echo "---"; echo "_Generado por architecture-debate. Traza completa: \`$D/bus.jsonl\`_"
  } > "$D/decision.md"

  bus system close "decision.md" "$status"
  echo "ADR: $D/decision.md   estado: $status   blockers abiertos: $blockers"
  [[ "$status" == "agreed" ]] || exit 2   # falla ruidosamente: el gate no pasó
}

case "${1:-}" in
  init)   shift; cmd_init "$@" ;;
  blind)  shift; cmd_blind "$@" ;;
  submit) shift; cmd_submit "$@" ;;
  turn)   shift; cmd_turn "$@" ;;
  status) shift; cmd_status "$@" ;;
  close)  shift; cmd_close "$@" ;;
  *) die "uso: debate.sh <init|blind|submit|turn|status|close>" ;;
esac
```

### 5.1 Detalles que no son accidentales

- **`--mode plan`**: el crítico no escribe en el repo.
- **`--add-dir "$REPO"`**: sin esto `agy` no ve tus archivos, busca, se bloquea y expira. Es el fallo número uno.
- **Wrapper PTY**: `agy -p` tiene bugs abiertos de stdout vacío y cuelgue en contextos no-TTY. `script -qec` le da una terminal falsa. Si en tu máquina ya funciona directo, poné `DEBATE_PTY=0`.
- **Degradación de blockers en el validador**: un blocker sin alternativa ni evidencia baja a `minor` automáticamente y queda marcado con `⤓` en el ADR. El modelo no puede bloquear con retórica.
- **`exit 2` en `close`**: si no hubo acuerdo, el script falla. Eso permite encadenarlo como gate real en CI o en el orquestador.

---

## 6. `SKILL.md`

```markdown
---
name: architecture-debate
description: >
  Somete una decisión arquitectónica YA REDACTADA a debate contradictorio contra
  un modelo de otra familia (Gemini 3.1 Pro vía Antigravity CLI) y produce un ADR.
  Usar SOLO cuando el usuario lo pida explícitamente ("debatí esto", "contrastá
  esta decisión") o cuando un spec de diseño tenga una sección "## Decisiones
  abiertas" no vacía. NO usar para preguntas generales de arquitectura ni para
  revisar código.
allowed-tools: Bash, Read, Write
---

# Debate arquitectónico

Ejecutás el protocolo llamando a `scripts/debate.sh`. **No improvises el loop:**
el script decide las rondas, valida los turnos y determina la convergencia.

## Secuencia

1. `bash scripts/debate.sh init <ruta-al-spec.md>`
2. Completá `context.md` con los criterios y sus pesos, derivados del spec y de
   las restricciones reales del proyecto. Pedí confirmación al usuario antes de
   seguir: los criterios quedan congelados.
3. `bash scripts/debate.sh blind` — agy propone sin ver nada tuyo.
   **No escribas tu propuesta antes de este paso.**
4. Redactá tu propuesta como JSON del esquema `schema/turn.json`
   (`role: "proposal"`) y registrala con `submit`.
5. `turn` → leé la crítica de agy. Para cada objeción: aceptala (concession y
   ajustá la propuesta) o rebatila con evidencia. Redactá el turno
   (`role: "rebuttal"`) y `submit`.
6. Repetí 5 hasta que el script indique acuerdo o corte por rondas.
7. `close` → genera el ADR.

## Reglas

- No cambies los criterios ni sus pesos después del paso 2.
- No marques `verdict: agree` para cerrar rápido. Si seguís en desacuerdo,
  ponelo: el desacuerdo registrado vale más que un consenso fabricado.
- Si `close` sale con estado `escalated`, presentá al usuario las posiciones
  enfrentadas y las objeciones sin resolver. No decidas por él.
- Presupuesto por defecto: 6 llamadas a agy. Si se agota, cerrá y escalá.

## Salida

`decision.md` se commitea junto al spec. Es obligatorio para cerrar la fase de diseño.
```

---

## 7. Integración en el pipeline SDD

Es un **gate, no un paso**. Punto de inserción: entre el spec de diseño redactado y el arranque de implementación — cuando la decisión ya está escrita pero antes de que cueste deshacerla.

```
discovery → spec funcional → spec de diseño
                                  │
                                  ▼
                        ┌──────────────────┐
                        │ architecture-    │  ← perfil Opus/Sonnet
                        │ debate (gate)    │
                        └────────┬─────────┘
                     agreed ─────┴───── escalated
                        │                  │
                        ▼                  ▼
                  implementación      decisión humana
                  (DeepSeek V4)       → luego implementación
```

Corre en el perfil de specs, nunca en el de implementación: un debate arquitectónico contra un modelo de implementación no aporta.

### Disparo estrecho

Los skills se activan por matching de descripción. Si la describís como "para decisiones de arquitectura" se va a disparar en cada pregunta y te quema la cuota de Google en una mañana. La descripción del `SKILL.md` de arriba exige invocación explícita o una condición dura en el spec — mantenela así.

### Qué hace esto valioso a 60 desarrolladores

El output real no es el debate: es la tabla de objeciones **descartadas y por qué**. Eso es lo que responde la pregunta de dentro de dos años cuando alguien pregunte por qué no usaron la opción obvia. Por eso el ADR se genera siempre, incluso en desacuerdo, y por eso es obligatorio para cerrar la fase.

---

## 8. Verificación previa (hacelo antes de la primera corrida)

```bash
agy models                          # confirmá el string exacto del modelo
agy help                            # expone flags que --help no lista
agy --model "Gemini 3.1 Pro (High)" --add-dir . --mode plan \
    --print-timeout 60s -p "Respondé exactamente: PONG" ; echo "exit=$?"
```

- Si eso devuelve vacío o se cuelga → estás en el bug de no-TTY, dejá `DEBATE_PTY=1`.
- Si `agy help` expone `--output-format json` / `--json-schema`, usalos en `run_agy` y podés simplificar `extract_json`. Las fuentes se contradicen sobre si existen; verificá en tu versión.
- Chequeá tu cuota antes de encadenar debates: cada uno consume hasta 6 llamadas.

## 9. Limitación honesta

La contraparte es Gemini 3.1 Pro, no un par idéntico. Su valor está en el **recall de objeciones** — encuentra agujeros que Opus 5 no se iba a hacer solo, porque viene de otro corpus y otros sesgos. No es un juez. La ponderación final de criterios y la firma del ADR siguen siendo tuyas.

Y no busques Claude Opus 4.6 dentro de `agy` para "nivelar": sería la misma familia discutiendo consigo misma, con el modelo más viejo del lado de Google, quemando cuota de Google para hacerlo. La diversidad de familia es todo el punto.
