import os from 'node:os'
import type net from 'node:net'
import { armarMensajeJson } from '../../compartido/protocolo'
import { motivoDeError } from './errores'

export type TipoCorte = 'cancelado' | 'error'

// Cuánto esperamos a que el aviso de "cancelar" salga por la red antes de cortar a la fuerza
const ESPERA_CIERRE_MS = 2000

// Lleva la cuenta de POR QUÉ se terminó una conexión.
// La primera causa gana: si el usuario canceló, el cierre del socket que viene
// después no pisa el motivo con un "se perdió la conexión".
export class Corte {
  motivo: string | null = null
  tipo: TipoCorte = 'error'
  terminado = false // true = terminó bien: el cierre del socket ya NO es un error
  ultimoError: unknown = null // el último error de red que tiró el socket
  ipLocal?: string // la IP por la que salimos, para saber si se cayó NUESTRA red

  // Se rechaza en cuanto hay un corte: sirve para destrabar cualquier "await"
  readonly promesa: Promise<never>
  private rechazar: (error: Error) => void = () => {}

  constructor() {
    this.promesa = new Promise<never>((_, reject) => {
      this.rechazar = reject
    })
    this.promesa.catch(() => {}) // evita "UnhandledPromiseRejection" si nadie la estaba esperando
  }

  get activo(): boolean {
    return !this.motivo && !this.terminado
  }

  cortar(motivo: string, tipo: TipoCorte = 'error'): void {
    if (!this.activo) return
    this.motivo = motivo
    this.tipo = tipo
    this.rechazar(new Error(motivo))
  }

  // El socket se cerró sin que nadie avisara: averiguamos de qué lado fue el problema
  cortarPorRed(): void {
    this.cortar(this.diagnosticar(), 'error')
  }

  // Espera una promesa, pero sale con error si la conexión se corta en el medio
  esperar<T>(promesa: Promise<T>): Promise<T> {
    return Promise.race([promesa, this.promesa])
  }

  private diagnosticar(): string {
    if (this.ipLocal && !existeIpLocal(this.ipLocal)) {
      return 'Se desconectó tu red (cable de red o Wi-Fi). Revisá la conexión y volvé a intentar.'
    }
    if (this.ultimoError) return motivoDeError(this.ultimoError)
    return 'El otro dispositivo cerró la conexión de golpe (¿se cerró la app o perdió la red?)'
  }
}

// Si sacás el cable, la placa de red pierde su IP: así sabemos que el problema es de ESTE lado
function existeIpLocal(ip: string): boolean {
  const buscada = ip.replace(/^::ffff:/, '')
  return Object.values(os.networkInterfaces())
    .flat()
    .some((interfaz) => interfaz?.address === buscada)
}

// Le manda al otro dispositivo el motivo y cierra la conexión.
// Usamos end() y no destroy() para que el mensaje llegue antes del cierre.
// esError = fue un problema (disco lleno, archivo ilegible…), no una cancelación de la persona.
export function avisarYCerrar(socket: net.Socket | null, motivoParaElOtro: string, esError = false): void {
  if (!socket || socket.destroyed) return
  socket.resume() // si estaba pausado por backpressure, que no quede trabado
  if (!socket.writableEnded) {
    socket.end(armarMensajeJson({ tipo: 'cancelar', datos: { motivo: motivoParaElOtro, esError } }))
  }
  // Si la red está caída el aviso nunca sale: cortamos igual
  setTimeout(() => socket.destroy(), ESPERA_CIERRE_MS).unref()
}