// Claude starts this stdio MCP transport. Tool execution stays with the gateway's caller.
import { connect } from 'node:net'

const socket = connect(process.argv[2])
socket.on('connect', () => {
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
})
socket.on('error', () => { process.exitCode = 1 })
socket.on('close', () => process.stdin.destroy())
process.stdin.on('error', () => socket.destroy())
process.stdout.on('error', () => socket.destroy())
