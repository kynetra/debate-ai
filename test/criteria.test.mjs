import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseContext } from '../src/criteria.mjs'

const WEIGHTS = `## Criterios (suman 100)

- Coste de agregar la 2ª pasarela   60
- Blast radius de un fallo          40
`

test('a prose section titled "Restricciones reales" is not read as pass/fail gates', () => {
  // Found by running a real debate: five descriptive bullets of project
  // background were being admitted as constraints, and a violated constraint is
  // an automatic, undemotable blocker. Background is not a gate.
  const { constraints } = parseContext(`# Contexto

## Restricciones reales del proyecto

- .NET 9, EF Core 9, PostgreSQL
- No hay bus de mensajes hoy
- Equipo de 4 desarrolladores

## Restricciones (pasa / no pasa)

- Cumple PCI-DSS SAQ-A
- No introduce un worker aparte

${WEIGHTS}`)

  assert.deepEqual(constraints, ['Cumple PCI-DSS SAQ-A', 'No introduce un worker aparte'])
})

test('an unmarked constraints heading still works when it is the only one', () => {
  const { constraints } = parseContext(`## Constraints

- PCI-DSS SAQ-A

${WEIGHTS}`)
  assert.deepEqual(constraints, ['PCI-DSS SAQ-A'])
})

test('weights survive labels that contain their own numbers', () => {
  const { criteria } = parseContext(`## Criterios (suman 100)

- Coste de agregar la 2ª pasarela   70
- Coste operativo a 2 años          30
`)
  assert.deepEqual(
    criteria.map((c) => c.weight),
    [70, 30]
  )
})

test('duplicate labels get distinct keys', () => {
  const { criteria } = parseContext(`## Criteria (sum to 100)

- Operating cost   50
- Operating cost   50
`)
  assert.deepEqual(
    criteria.map((c) => c.key),
    ['operating-cost', 'operating-cost-2']
  )
})

test('a criterion without a weight is refused, with the fix spelled out', () => {
  assert.throws(
    () => parseContext(`## Criteria (sum to 100)\n\n- Reversibility\n`),
    (err) => /criterion without a weight/.test(err.message)
  )
})

test('a constraint carrying a number is refused as a miscategorized criterion', () => {
  assert.throws(
    () => parseContext(`## Constraints (pass/fail)\n\n- Latency budget 200\n\n${WEIGHTS}`),
    (err) => /Constraints are pass\/fail/.test(err.message)
  )
})

test('more than eight criteria is refused', () => {
  const many = Array.from({ length: 9 }, (_, i) => `- Criterion ${i}   ${i === 0 ? 20 : 10}`).join('\n')
  assert.throws(
    () => parseContext(`## Criteria (sum to 100)\n\n${many}\n`),
    (err) => /too many/.test(err.message)
  )
})
