import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Alert } from 'react-native'
import type { Beacon, Dispositivo, OfertaLote, ProgresoTransferencia } from '../compartido/tipos'
import type { DecisionRecepcion } from '../transferencia/recibirArchivo'
import { cancelarLote } from '../transferencia/activas'
import { limpiarParciales } from '../transferencia/parciales'
import { Descubrimiento } from '../red/descubrimiento'
import { iniciarServidorTcp } from '../red/servidorTcp'
import { escucharCambiosDeWifi } from '../red/wifi'
import { cargarAjustes, guardarAlias, type Ajustes } from '../services/ajustes'
import { elegirCarpeta, nombreLegible, obtenerCarpetaGuardada } from '../services/carpetaRecibidos'
import type { Directory } from 'expo-file-system'
import { mostrarProgresoEnSegundoPlano, terminarSegundoPlano } from '../services/segundoPlano'
import { PUERTO_TCP } from '../config/constantes'
import { vibrarError, vibrarExito } from '../utils/vibracion'

export interface OfertaPendiente {
  oferta: OfertaLote
  responder: (idsAceptados: string[]) => void // vacío = rechazar todo
  descartar: () => void // la conexión se cortó mientras el diálogo estaba abierto
}

interface Servicios {
  ajustes: Ajustes | null
  enWifi: boolean
  dispositivos: Dispositivo[]
  progreso: ProgresoTransferencia | null
  ofertaPendiente: OfertaPendiente | null
  carpetaRecibidos: string
  servidorActivo: boolean
  ip: string | null
  envios: ProgresoTransferencia[] // lo que se ENVIÓ, para la pantalla Enviar (no se pierde al cambiar de pantalla)
  limpiarEnvios: () => void
  recepciones: ProgresoTransferencia[] // lo que se está RECIBIENDO, para la pantalla Recibir
  limpiarRecepciones: () => void
  loteRecibiendo: string | null // cambia cuando empieza a llegar un lote nuevo
  cambiarCarpeta: () => Promise<void>
  cancelar: (progreso: ProgresoTransferencia) => void
  actualizarProgreso: (progreso: ProgresoTransferencia) => void
  cambiarAlias: (alias: string) => Promise<void>
  agregarIp: (ip: string) => void
}

const ContextoServicios = createContext<Servicios | null>(null)

// Arranca UNA sola vez el descubrimiento UDP y el servidor TCP,
// y comparte su estado con todas las pantallas.
export function ServiciosProvider({ children }: { children: ReactNode }) {
  const [ajustes, setAjustes] = useState<Ajustes | null>(null)
  const [enWifi, setEnWifi] = useState(false)
  const [dispositivos, setDispositivos] = useState<Dispositivo[]>([])
  const [progreso, setProgreso] = useState<ProgresoTransferencia | null>(null)
  // Cola de ofertas: si llegan varias juntas, se muestran de a una (no se pisan entre sí)
  const [ofertas, setOfertas] = useState<OfertaPendiente[]>([])
  const descubrimiento = useRef<Descubrimiento | null>(null)
  // useRef (y no solo useState) porque el servidor TCP lee la carpeta desde un callback
  // creado al arrancar: con un ref siempre ve el valor actual.
  const carpeta = useRef<Directory | null>(null)
  const [carpetaRecibidos, setCarpetaRecibidos] = useState('Sin elegir')
  const [servidorActivo, setServidorActivo] = useState(false)
  const [ip, setIp] = useState<string | null>(null)
  const [envios, setEnvios] = useState<Record<string, ProgresoTransferencia>>({})
  const [recepciones, setRecepciones] = useState<Record<string, ProgresoTransferencia>>({})
  const [loteRecibiendo, setLoteRecibiendo] = useState<string | null>(null)
  const lotesAvisados = useRef(new Set<string>()) // una sola alerta por lote
  const ofertasAbiertas = useRef(new Map<string, OfertaPendiente>()) // por idLote, para cerrarlas si se corta

  useEffect(() => {
    limpiarParciales()
    cargarAjustes().then(setAjustes)
    obtenerCarpetaGuardada().then(actualizarCarpeta)
    return escucharCambiosDeWifi((hayWifi, nuevaIp) => {
      setEnWifi(hayWifi)
      setIp(nuevaIp)
    })
  }, [])

  // Solo escaneamos con Wi-Fi. Si se corta, paramos; si vuelve, retomamos solos.
  useEffect(() => {
    if (!ajustes || !enWifi) return

    descubrimiento.current = new Descubrimiento(crearBeacon(ajustes), setDispositivos)
    descubrimiento.current.iniciar()
    const detenerServidor = iniciarServidorTcp(
      { preguntarAlUsuario, alProgreso: actualizarProgreso, alCancelarOferta: cerrarOferta },
      setServidorActivo
    )

    return () => {
      descubrimiento.current?.detener()
      detenerServidor()
      setServidorActivo(false)
    }
  }, [ajustes?.idDispositivo, enWifi])

  function actualizarCarpeta(nueva: Directory | null): void {
    carpeta.current = nueva
    setCarpetaRecibidos(nombreLegible(nueva))
  }

  async function cambiarCarpeta(): Promise<void> {
    const nueva = await elegirCarpeta()
    if (nueva) actualizarCarpeta(nueva)
  }

  // Devuelve carpeta + archivos aceptados, o null si el usuario rechaza todo.
  // Si todavía no eligió carpeta, se la pedimos en el momento de aceptar.
  function preguntarAlUsuario(oferta: OfertaLote): Promise<DecisionRecepcion | null> {
    return new Promise((resolve) => {
      const pendiente: OfertaPendiente = {
        oferta,
        responder: async (idsAceptados) => {
          ofertasAbiertas.current.delete(oferta.idLote)
          setOfertas((anteriores) => anteriores.filter((o) => o !== pendiente))
          if (idsAceptados.length === 0) return resolve(null)

          if (!carpeta.current) actualizarCarpeta(await elegirCarpeta())
          resolve(carpeta.current ? { carpeta: carpeta.current, idsAceptados } : null)
        },
        descartar: () => {
          ofertasAbiertas.current.delete(oferta.idLote)
          setOfertas((anteriores) => anteriores.filter((o) => o !== pendiente))
          resolve(null)
        }
      }
      ofertasAbiertas.current.set(oferta.idLote, pendiente)
      setOfertas((anteriores) => [...anteriores, pendiente])
    })
  }

  // El emisor canceló o se cortó la red con el diálogo abierto: lo cerramos
  // (la alerta con el motivo la muestra actualizarProgreso)
  function cerrarOferta(idLote: string): void {
    ofertasAbiertas.current.get(idLote)?.descartar()
  }

  function actualizarProgreso(nuevo: ProgresoTransferencia): void {
    setProgreso(nuevo)

    if (nuevo.direccion === 'envio') {
      setEnvios((anteriores) => ({ ...anteriores, [nuevo.idTransferencia]: nuevo }))
    }

    if (nuevo.direccion === 'recepcion') {
      setRecepciones((anteriores) => {
        // El primer aviso de un lote nuevo lleva al usuario a la pantalla Recibir
        if (!Object.values(anteriores).some((r) => r.idLote === nuevo.idLote)) setLoteRecibiendo(nuevo.idLote)
        return { ...anteriores, [nuevo.idTransferencia]: nuevo }
      })
    }

    if (nuevo.estado === 'error' || nuevo.estado === 'cancelado') avisarInterrupcion(nuevo)
    const enCurso = nuevo.estado === 'enviando' || nuevo.estado === 'recibiendo'

    if (enCurso) {
      mostrarProgresoEnSegundoPlano(nuevo.nombre, nuevo.porcentaje)
      return
    }
    if (nuevo.estado === 'esperando') return

    terminarSegundoPlano()
    if (nuevo.estado === 'completado') vibrarExito()
    else vibrarError()
  }

  // Alerta cuando una transferencia se corta (se cayó el Wi-Fi, error de escritura, el otro canceló…).
  // Una sola por lote, aunque fallen varios archivos. La clave lleva la dirección porque
  // si te mandás algo a vos mismo, el envío y la recepción comparten idLote.
  function avisarInterrupcion(progreso: ProgresoTransferencia): void {
    const clave = `${progreso.direccion}:${progreso.idLote}`
    if (lotesAvisados.current.has(clave)) return
    lotesAvisados.current.add(clave)
    const esEnvio = progreso.direccion === 'envio'
    const accion = esEnvio ? 'el envío de' : 'la recepción de'
    const despues = esEnvio
      ? 'La subida se detuvo. Tu selección sigue guardada: podés reintentar cuando la conexión vuelva.'
      : 'El archivo incompleto se borró. Pedí que te lo vuelvan a enviar.'
    Alert.alert(
      progreso.estado === 'cancelado' ? 'Se canceló la transferencia' : 'Se interrumpió la transferencia',
      `Se cortó ${accion} "${progreso.nombre}".\n\n${progreso.mensajeError ?? 'Error desconocido'}\n\n${despues}`
    )
  }

  // Cancela todo el lote. Como lo canceló el propio usuario, no le mostramos la alerta.
  function cancelar(t: ProgresoTransferencia): void {
    lotesAvisados.current.add(`${t.direccion}:${t.idLote}`)
    cancelarLote(t.direccion, t.idLote)
  }

  function limpiarEnvios(): void {
    setEnvios((anteriores) =>
      Object.fromEntries(Object.entries(anteriores).filter(([, e]) => e.estado === 'enviando' || e.estado === 'esperando'))
    )
  }

  function limpiarRecepciones(): void {
    setRecepciones((anteriores) =>
      Object.fromEntries(Object.entries(anteriores).filter(([, r]) => r.estado === 'recibiendo'))
    )
  }

  // Para equipos en otra subred: les mandamos el beacon directo a su IP
  function agregarIp(ip: string): void {
    descubrimiento.current?.agregarIp(ip)
  }

  async function cambiarAlias(alias: string): Promise<void> {
    if (!ajustes || !alias.trim()) return
    const nuevos = await guardarAlias(ajustes, alias)
    setAjustes(nuevos)
    descubrimiento.current?.actualizarBeacon(crearBeacon(nuevos))
  }

  return (
    <ContextoServicios.Provider
      value={{
        ajustes, enWifi, dispositivos, progreso, ofertaPendiente: ofertas[0] ?? null,
        carpetaRecibidos, servidorActivo, cambiarCarpeta, cancelar,
        recepciones: Object.values(recepciones), limpiarRecepciones, loteRecibiendo,
        ip, envios: Object.values(envios), limpiarEnvios, actualizarProgreso, cambiarAlias, agregarIp
      }}
    >
      {children}
    </ContextoServicios.Provider>
  )
}

function crearBeacon(ajustes: Ajustes): Beacon {
  return { id: ajustes.idDispositivo, alias: ajustes.alias, tipo: 'celular', puertoTcp: PUERTO_TCP }
}

export function useServicios(): Servicios {
  const contexto = useContext(ContextoServicios)
  if (!contexto) throw new Error('useServicios debe usarse dentro de <ServiciosProvider>')
  return contexto
}
