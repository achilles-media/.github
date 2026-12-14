import { cpSync, rmSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
cpSync('web', 'dist', { recursive: true })
console.log('dist gerado')
