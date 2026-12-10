import dgram from 'node:dgram'
import os from 'node:os'
import type { Beacon, Dispositivo } from '../../compartido/tipos'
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
// Ej: si somos 10.56.2.29 probamos 10.56.0.1 ... 10.56.10.254.
// Así nos encontramos aunque el broadcast no cruce (subredes distintas).
// No sirve si la red bloquea la comunicación entre dispositivos: ahí hace falta un hotspot.
const RADIO_SUBREDES = 8
const INTERVALO_BARRIDO_MS = 15000
const IPS_POR_LOTE = 100
const PAUSA_ENTRE_LOTES_MS = 20

// Descubrimiento por UDP:
// 1. Cada 2s mandamos un beacon por broadcast ("soy X y escucho en el puerto Y").
// 2. Escuchamos los beacons de los demás y los guardamos con la hora de llegada.
// 3. Cada 1s borramos los que no mandaron nada en 6s (TTL).
//    Así, si alguien apaga el Wi-Fi, desaparece solo de la lista.
// 4. Cada 15s barremos el rango de IPs cercano (ver arriba).
export class Descubrimiento {
  private socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  private dispositivos = new Map<string, Dispositivo>()
  // IPs a las que también mandamos el beacon directo (las agregadas a mano y las que nos
  // contestaron). Se llena sola: apenas encontramos a alguien, ya no dependemos del barrido.
  private ipsDirectas = new Set<string>()
  private temporizadores: NodeJS.Timeout[] = []
  private temporizadorLote: NodeJS.Timeout | null = null
  private barridoEnCurso = false

  constructor(
    private obtenerMiBeacon: () => Beacon,
    private alCambiarLista: AlCambiarLista
  ) {}

  iniciar(): void {
    this.socket.on('message', (mensaje, info) => this.procesarBeacon(mensaje, info.address))
    this.socket.on('error', (error) => console.error('[UDP] error:', error.message))

    this.socket.bind(PUERTO_UDP, () => {
      this.socket.setBroadcast(true)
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
    if (this.temporizadorLote) clearTimeout(this.temporizadorLote)
    this.socket.close()
  }

  obtenerLista(): Dispositivo[] {
    return [...this.dispositivos.values()]
  }

  agregarIp(ip: string): void {
    this.ipsDirectas.add(ip.trim())
    this.enviarBeacon() // avisamos enseguida, sin esperar los 2 segundos
  }

  private enviarBeacon(): void {
    const mensaje = Buffer.from(JSON.stringify(this.obtenerMiBeacon()))
    this.socket.send(mensaje, PUERTO_UDP, IP_BROADCAST)
    // Además, directo (unicast) a cada IP conocida: así llega aunque esté en otra subred
    this.ipsDirectas.forEach((ip) => this.socket.send(mensaje, PUERTO_UDP, ip))
  }

  // Manda el beacon a cada IP del rango, de a lotes para no saturar la red
  private barrerRango(): void {
    if (this.barridoEnCurso) return
    const ips = ipsDelRango(obtenerIpLocal())
    if (ips.length === 0) return

    const mensaje = Buffer.from(JSON.stringify(this.obtenerMiBeacon()))
    this.barridoEnCurso = true
    let posicion = 0

    const enviarLote = (): void => {
      const fin = Math.min(posicion + IPS_POR_LOTE, ips.length)
      for (; posicion < fin; posicion++) this.socket.send(mensaje, PUERTO_UDP, ips[posicion])

      if (posicion < ips.length) {
        this.temporizadorLote = setTimeout(enviarLote, PAUSA_ENTRE_LOTES_MS)
      } else {
        this.barridoEnCurso = false
      }
    }
    enviarLote()
  }

  private procesarBeacon(mensaje: Buffer, ip: string): void {
    const beacon = leerBeacon(mensaje)
    if (!beacon) return
    if (beacon.id === this.obtenerMiBeacon().id) return // es nuestro propio beacon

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
    this.alCambiarLista(this.obtenerLista())
  }
}

// Todas las IPs de nuestra subred y las vecinas (sin la nuestra)
function ipsDelRango(ipLocal: string): string[] {
  const partes = ipLocal.split('.').map(Number)
  if (partes.length !== 4 || partes.some((n) => Number.isNaN(n)) || ipLocal === '127.0.0.1') return []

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
    const datos = JSON.parse(mensaje.toString())
    const esValido = datos.id && datos.alias && datos.puertoTcp
    return esValido ? datos : null
  } catch {
    return null // llegó algo que no es nuestro, lo ignoramos
  }
}

export function obtenerIpLocal(): string {
  for (const interfaces of Object.values(os.networkInterfaces())) {
    const ipv4 = interfaces?.find((i) => i.family === 'IPv4' && !i.internal)
    if (ipv4) return ipv4.address
  }
  return '127.0.0.1'
}