import NetInfo, { NetInfoStateType } from '@react-native-community/netinfo'
import type TcpSocket from 'react-native-tcp-socket'
import { armarMensajeJson } from '../compartido/protocolo'
import { MENSAJE_SIN_WIFI, motivoDeError } from './errores'

type Socket = ReturnType<typeof TcpSocket.createConnection>

export type TipoCorte = 'cancelado' | 'error'

// Cuánto esperamos a que el aviso de "cancelar" salga por la red antes de cortar a la fuerza
const ESPERA_CIERRE_MS = 2000

// Igual que en el escritorio: lleva la cuenta de POR QUÉ se terminó una conexión.
// La primera causa gana: si se cortó el Wi-Fi, el cierre del socket que viene
// después no pisa el motivo con un "se perdió la conexión" genérico.
export class Corte {
  motivo: string | null = null
  tipo: TipoCorte = 'error'
  terminado = false // true = terminó bien: el cierre del socket ya NO es un error
  ultimoError: unknown = null // el último error de red que tiró el socket

  // Se rechaza en cuanto hay un corte: sirve para destrabar cualquier "await"
  readonly promesa: Promise<never>
  private rechazar: (error: Error) => void = () => {}
  private dejarDeVigilar: (() => void) | null = null

  constructor() {
    this.promesa = new Promise<never>((_, reject) => {
      this.rechazar = reject
    })
    this.promesa.catch(() => {}) // evita "Possible unhandled promise rejection" si nadie la esperaba
  }

  get activo(): boolean {
    return !this.motivo && !this.terminado
  }

  cortar(motivo: string, tipo: TipoCorte = 'error'): void {
    if (!this.activo) return
    this.motivo = motivo
    this.tipo = tipo
    this.soltarWifi()
    this.rechazar(new Error(motivo))
  }

  // El socket se cerró sin que nadie avisara
  cortarPorRed(): void {
    this.cortar(motivoDeError(this.ultimoError, 'El otro dispositivo cerró la conexión de golpe (¿se cerró la app o perdió la red?)'))
  }

  marcarTerminado(): void {
    this.terminado = true
    this.soltarWifi()
  }

  // Espera una promesa, pero sale con error si la conexión se corta en el medio
  esperar<T>(promesa: Promise<T>): Promise<T> {
    return Promise.race([promesa, this.promesa])
  }

  // Si el celular pierde el Wi-Fi a mitad de camino, TCP puede tardar mucho en darse cuenta
  // (o no darse cuenta nunca). Escuchamos a Android directamente y cortamos al instante.
  vigilarWifi(alPerderlo: () => void): void {
    if (this.dejarDeVigilar || !this.activo) return
    this.dejarDeVigilar = NetInfo.addEventListener((estado) => {
      // "unknown" aparece un instante mientras Android averigua el estado: no es un corte
      const sinWifi =
        estado.isConnected === false || (estado.type !== NetInfoStateType.wifi && estado.type !== NetInfoStateType.unknown)
      if (!sinWifi || !this.activo) return
      this.cortar(MENSAJE_SIN_WIFI, 'error')
      alPerderlo()
    })
  }

  private soltarWifi(): void {
    this.dejarDeVigilar?.()
    this.dejarDeVigilar = null
  }
}

// Le manda al otro dispositivo el motivo y cierra la conexión.
// Usamos end() y no destroy() para que el mensaje llegue antes del cierre.
// esError = fue un problema (Wi-Fi caído, sin espacio…), no una cancelación de la persona.
export function avisarYCerrar(socket: Socket | null, motivoParaElOtro: string, esError = true): void {
  if (!socket || socket.destroyed) return
  try {
    socket.resume() // si estaba pausado, que no quede trabado
    socket.end(armarMensajeJson({ tipo: 'cancelar', datos: { motivo: motivoParaElOtro, esError } }))
  } catch {
    // el socket ya estaba roto: no hay a quién avisarle
  }
  // Si la red está caída el aviso nunca sale: cortamos igual
  setTimeout(() => {
    if (!socket.destroyed) socket.destroy()
  }, ESPERA_CIERRE_MS)
}
