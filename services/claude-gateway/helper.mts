// Claude starts this stdio MCP transport. Tool execution stays with the gateway's caller.
import { connect } from 'node:net'

const socketPath = process.argv[2]
if (!socketPath) throw new Error('Missing Claude gateway socket path.')
const socket = connect(socketPath)
socket.on('connect', () => {
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
})
socket.on('error', () => { process.exitCode = 1 })
socket.on('close', () => process.stdin.destroy())
process.stdin.on('error', () => socket.destroy())
process.stdout.on('error', () => socket.destroy())
