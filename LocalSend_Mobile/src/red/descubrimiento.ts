import dgram from 'react-native-udp'
import { Buffer } from 'buffer'
import type { Beacon, Dispositivo } from '../compartido/tipos'
import {
  IP_BROADCAST,
  INTERVALO_BEACON_MS,
  INTERVALO_LIMPIEZA_MS,
  PUERTO_UDP,
  TTL_DISPOSITIVO_MS
} from '../config/constantes'

type AlCambiarLista = (dispositivos: Dispositivo[]) => void

// Barrido de IPs: además del broadcast, mandamos el beacon directo (unicast) a todas las IPs
// de nuestra subred y de las subredes vecinas (tercer número de la IP ± RADIO_SUBREDES).
// Ej: si somos 10.56.5.40 probamos 10.56.0.1 ... 10.56.13.254.
// No sirve si la red bloquea la comunicación entre dispositivos: ahí hace falta un hotspot.
const RADIO_SUBREDES = 8
const INTERVALO_BARRIDO_MS = 15000
const IPS_POR_LOTE = 100
const PAUSA_ENTRE_LOTES_MS = 20

// Misma lógica que en el escritorio:
// beacon por broadcast cada 2s + borrar a quien no se reporta en 6s (TTL) + barrido de IPs cada 15s.
export class Descubrimiento {
  private socket: ReturnType<typeof dgram.createSocket> | null = null
  private dispositivos = new Map<string, Dispositivo>()
  // IPs a las que también mandamos el beacon directo (las agregadas a mano y las que nos
  // contestaron). Se llena sola: apenas encontramos a alguien, ya no dependemos del barrido.
  private ipsDirectas = new Set<string>()
  private temporizadores: ReturnType<typeof setInterval>[] = []
  private temporizadorLote: ReturnType<typeof setTimeout> | null = null
  private barridoEnCurso = false
  // Nuestra IP en la red: hace falta para saber qué rango barrer (la pone ServiciosProvider)
  private ipLocal = ''

  constructor(
    private miBeacon: Beacon,
    private alCambiarLista: AlCambiarLista
  ) {}

  iniciar(): void {
    if (this.socket) return
    const socket = dgram.createSocket({ type: 'udp4', reusePort: true })
    this.socket = socket

    socket.on('message', (mensaje: Buffer, info: { address: string }) => this.procesarBeacon(mensaje, info.address))
    socket.on('error', (error: Error) => console.warn('[UDP] error:', error.message))

    socket.bind(PUERTO_UDP)
    socket.once('listening', () => {
      socket.setBroadcast(true)
      this.enviarBeacon()
      this.barrerRango()
      this.temporizadores.push(
        setInterval(() => this.enviarBeacon(), INTERVALO_BEACON_MS),
        setInterval(() => this.borrarVencidos(), INTERVALO_LIMPIEZA_MS),
        setInterval(() => this.barrerRango(), INTERVALO_BARRIDO_MS)
      )
    })
  }

  detener(): void {
    this.temporizadores.forEach(clearInterval)
    this.temporizadores = []
    if (this.temporizadorLote) clearTimeout(this.temporizadorLote)
    this.temporizadorLote = null
    this.barridoEnCurso = false
    this.socket?.close()
    this.socket = null
    this.dispositivos.clear()
    this.avisarCambio()
  }

  actualizarBeacon(beacon: Beacon): void {
    this.miBeacon = beacon
  }

  // Avisa cuál es nuestra IP (ej: "10.56.5.40") para poder barrer el rango cercano
  establecerIpLocal(ip: string): void {
    this.ipLocal = ip
  }

  agregarIp(ip: string): void {
    this.ipsDirectas.add(ip.trim())
    this.enviarBeacon() // avisamos enseguida, sin esperar los 2 segundos
  }

  private enviarBeacon(): void {
    const mensaje = Buffer.from(JSON.stringify(this.miBeacon))
    this.socket?.send(mensaje, 0, mensaje.length, PUERTO_UDP, IP_BROADCAST, () => {})
    // Además, directo (unicast) a cada IP conocida: así llega aunque esté en otra subred
    this.ipsDirectas.forEach((ip) => this.socket?.send(mensaje, 0, mensaje.length, PUERTO_UDP, ip, () => {}))
  }

  // Manda el beacon a cada IP del rango, de a lotes para no saturar la red
  private barrerRango(): void {
    if (this.barridoEnCurso || !this.socket) return
    const ips = ipsDelRango(this.ipLocal)
    if (ips.length === 0) return

    const mensaje = Buffer.from(JSON.stringify(this.miBeacon))
    this.barridoEnCurso = true
    let posicion = 0

    const enviarLote = (): void => {
      const fin = Math.min(posicion + IPS_POR_LOTE, ips.length)
      for (; posicion < fin; posicion++) {
        this.socket?.send(mensaje, 0, mensaje.length, PUERTO_UDP, ips[posicion], () => {})
      }

      if (posicion < ips.length && this.socket) {
        this.temporizadorLote = setTimeout(enviarLote, PAUSA_ENTRE_LOTES_MS)
      } else {
        this.barridoEnCurso = false
      }
    }
    enviarLote()
  }

  private procesarBeacon(mensaje: Buffer, ip: string): void {
    const beacon = leerBeacon(mensaje)
    if (!beacon || beacon.id === this.miBeacon.id) return

    // Recordamos su IP: si nos encontró por barrido o por IP directa, así le contestamos y nos ve también
    this.ipsDirectas.add(ip)

    const anterior = this.dispositivos.get(beacon.id)
    this.dispositivos.set(beacon.id, { ...beacon, ip, ultimaVez: Date.now() })

    // Avisamos a la pantalla si es nuevo O si cambió algo visible (ej: le cambiaron el nombre).
    // Si solo se renovó el TTL, no hace falta volver a dibujar la lista.
    const cambioAlgo = !anterior || anterior.alias !== beacon.alias || anterior.tipo !== beacon.tipo || anterior.ip !== ip
    if (cambioAlgo) this.avisarCambio()
  }

  private borrarVencidos(): void {
    const ahora = Date.now()
    let huboCambios = false
    for (const [id, dispositivo] of this.dispositivos) {
      if (ahora - dispositivo.ultimaVez > TTL_DISPOSITIVO_MS) {
        this.dispositivos.delete(id)
        huboCambios = true
      }
    }
    if (huboCambios) this.avisarCambio()
  }

  private avisarCambio(): void {
    this.alCambiarLista([...this.dispositivos.values()])
  }
}

// Todas las IPs de nuestra subred y las vecinas (sin la nuestra)
function ipsDelRango(ipLocal: string): string[] {
  const partes = ipLocal.split('.').map(Number)
  if (partes.length !== 4 || partes.some((n) => Number.isNaN(n))) return []

  const [a, b, c] = partes
  const ips: string[] = []
  for (let tercero = Math.max(0, c - RADIO_SUBREDES); tercero <= Math.min(255, c + RADIO_SUBREDES); tercero++) {
    for (let cuarto = 1; cuarto <= 254; cuarto++) {
      const ip = `${a}.${b}.${tercero}.${cuarto}`
      if (ip !== ipLocal) ips.push(ip)
    }
  }
  return ips
}

function leerBeacon(mensaje: Buffer): Beacon | null {
  try {
    const datos = JSON.parse(Buffer.from(mensaje).toString())
    return datos.id && datos.alias && datos.puertoTcp ? datos : null
  } catch {
    return null
  }
}