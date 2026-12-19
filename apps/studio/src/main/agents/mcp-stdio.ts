import { spawn, type ChildProcess } from 'node:child_process'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { stderrTail } from './base'
import { whichSync } from './detect'
import { launch } from './launch'
import { supervise } from './supervisor'

export class McpStdio implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  private child?: ChildProcess
  private stop?: () => void
  private exited?: Promise<void>
  private stderr = ''
  private readonly buffer = new ReadBuffer()

  constructor(private readonly command: string, private readonly args: string[], private readonly env: NodeJS.ProcessEnv) {}

  /** Recent stderr lines captured from the server process, for actionable diagnostics on failure. */
  lastStderr(): string {
    return stderrTail(this.stderr, 8)
  }

  start(): Promise<void> {
    const resolved = whichSync(this.command, this.env) ?? this.command
    const { file, args, verbatim } = launch(resolved, this.args)
    const child = spawn(file, args, {
      env: this.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      windowsHide: true, windowsVerbatimArguments: verbatim
    })
    const supervisor = supervise(child)
    this.child = child
    this.stop = supervisor.finish
    this.stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-8192)
    })
    this.exited = new Promise((resolve) => child.once('close', () => {
      this.child = undefined
      this.buffer.clear()
      this.onclose?.()
      resolve()
    }))
    child.stdin.on('error', (error) => this.onerror?.(error))
    child.stdout.on('error', (error) => this.onerror?.(error))
    child.stderr.on('error', () => undefined)
    child.stdout.on('data', (chunk: Buffer) => {
      try {
        this.buffer.append(chunk)
        for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message)
      } catch (error) {
        this.onerror?.(error as Error)
        supervisor.finish()
      }
    })
    return new Promise((resolve, reject) => {
      let settled = false
      child.once('spawn', () => {
        if (settled) return
        settled = true
        resolve()
      })
      child.on('error', (error) => {
        this.onerror?.(error)
        if (!settled) {
          settled = true
          reject(error)
        }
      })
    })
  }

  async close(): Promise<void> {
    this.stop?.()
    await this.exited
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const input = this.child?.stdin
    if (!input?.writable) throw new Error('MCP transport is closed')
    await new Promise<void>((resolve, reject) => {
      input.write(serializeMessage(message), (error) => error ? reject(error) : resolve())
    })
  }
}
