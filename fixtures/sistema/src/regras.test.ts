import { expect, test } from 'vitest'
import { somarLitros } from './regras'

test('soma só os valores válidos', () => {
  expect(somarLitros([10, -1, Number.NaN, 5.5])).toBe(15.5)
})
