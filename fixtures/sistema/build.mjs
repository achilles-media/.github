// Build de exemplo: copia web/ para dist/ (um sistema de verdade usaria o Vite).
import { cpSync, rmSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
cpSync('web', 'dist', { recursive: true })
console.log('dist gerado')
