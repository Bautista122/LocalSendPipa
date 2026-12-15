import type { Directory, File } from 'expo-file-system'
import { Buffer } from 'buffer'
import type TcpSocket from 'react-native-tcp-socket'
import type { ArchivoDeLote, OfertaLote, ProgresoTransferencia } from '../compartido/tipos'
import { LectorDeSobres, armarMensajeJson, type MensajeControl } from '../compartido/protocolo'
import { tipoMimeFinal } from '../compartido/tiposMime'
import { crearArchivoEnCarpeta } from '../services/carpetaRecibidos'
import { MedidorProgreso } from './progreso'
import { registrarLote } from './activas'
import { anotarParcial, olvidarParcial } from './parciales'
import { EscritorPorPartes } from './escritorPorPartes'
import { TIEMPO_INACTIVIDAD_MS } from '../config/constantes'
import { Corte, avisarYCerrar, type TipoCorte } from './corte'
import { MENSAJE_SIN_WIFI, errorConCodigo, motivoDeError } from './errores'

type Socket = ReturnType<typeof TcpSocket.createConnection>

export interface DecisionRecepcion {
  carpeta: Directory
  idsAceptados: string[]
}

export interface OpcionesRecepcion {
  // Devuelve carpeta + archivos aceptados, o null si el usuario rechaza todo
  preguntarAlUsuario: (oferta: OfertaLote) => Promise<DecisionRecepcion | null>
  alProgreso: (progreso: ProgresoTransferencia) => void
  // El emisor canceló (o se cortó) mientras el diálogo de "¿Aceptás?" estaba abierto: hay que cerrarlo
  alCancelarOferta?: (idLote: string) => void
}

interface ArchivoEnCurso {
  datos: ArchivoDeLote
  archivo: File | null // null = no se llegó a crear
  escritura: EscritorPorPartes | null
  medidor: MedidorProgreso
  bytesRecibidos: number
}

// Maneja UNA conexión entrante = UN lote de archivos.
// Si se corta el Wi-Fi, el emisor cancela o falla la escritura, la recepción se detiene,
// el archivo a medias se borra y la fila queda en 'error' con el motivo.
export function atenderConexion(socket: Socket, opciones: OpcionesRecepcion): void {
  const corte = new Corte()
  let oferta: OfertaLote | null = null
  let carpeta: Directory | null = null
  let actual: ArchivoEnCurso | null = null
  let esperandoDecision = false
  let desregistrar = (): void => {}

  const lector = new LectorDeSobres({
    alRecibirJson: (mensaje) => procesarControl(mensaje),
    alRecibirChunk: (chunk) => escribirChunk(chunk)
  })

  socket.setKeepAlive(true, 3000) // detecta la conexión muerta aunque no se esté mandando nada
  socket.on('data', (datos) => {
    try {
      lector.agregar(typeof datos === 'string' ? Buffer.from(datos) : Buffer.from(datos as Uint8Array))
    } catch {
      corte.ultimoError = new Error('Llegaron datos dañados del otro dispositivo')
      socket.destroy()
    }
  })
  socket.on('error', (error) => {
    corte.ultimoError = error // se informa en 'close', que siempre viene después
  })
  socket.on('timeout', () => {
    corte.ultimoError = errorConCodigo('ETIMEDOUT')
    socket.destroy()
  })
  socket.on('close', () => alCerrarse())

  // Si este celular pierde el Wi-Fi, cortamos al instante (sin esperar el timeout de TCP)
  corte.vigilarWifi(() => {
    descartarActual(corte.tipo, corte.motivo ?? MENSAJE_SIN_WIFI)
    if (esperandoDecision) avisarOfertaCancelada()
    avisarYCerrar(socket, 'Al otro dispositivo se le cortó el Wi-Fi')
  })

  function procesarControl(mensaje: MensajeControl): void {
    if (!corte.activo) return // después de un corte, lo que siga llegando se ignora
    if (mensaje.tipo === 'oferta') void recibirOferta(mensaje.datos)
    if (mensaje.tipo === 'inicio-archivo') empezarArchivo(mensaje.datos.id)
    if (mensaje.tipo === 'fin-archivo') terminarArchivo()
    if (mensaje.tipo === 'fin-lote') terminarLote()
    if (mensaje.tipo === 'cancelar') {
      // El emisor canceló o tuvo un error (por ejemplo, se le cortó el Wi-Fi): nos manda el motivo
      corte.cortar(mensaje.datos.motivo, mensaje.datos.esError ? 'error' : 'cancelado')
      socket.destroy() // 'close' se encarga de borrar el archivo a medias
    }
  }

  async function recibirOferta(datos: OfertaLote): Promise<void> {
    oferta = datos
    // Botón "Cancelar" de la pantalla
    desregistrar = registrarLote('recepcion', datos.idLote, cancelarDesdeAca)
    // NO pausamos el socket mientras el usuario decide: el emisor no manda datos
    // hasta tener respuesta, pero sí puede mandar "cancelar", y nos tiene que llegar.
    esperandoDecision = true
    let decision: DecisionRecepcion | null
    try {
      decision = await opciones.preguntarAlUsuario(datos)
    } finally {
      esperandoDecision = false
    }
    if (!corte.activo) return // se cortó mientras el diálogo estaba abierto

    carpeta = decision?.carpeta ?? null
    responder(decision?.idsAceptados ?? [])
  }

  function empezarArchivo(id: string): void {
    const datos = oferta?.archivos.find((a) => a.id === id)
    if (!oferta || !datos || !carpeta) return

    const medidor = new MedidorProgreso(
      { idTransferencia: id, idLote: oferta.idLote, nombre: datos.nombre, direccion: 'recepcion', tamanoTotal: datos.tamano },
      opciones.alProgreso
    )

    try {
      const nombre = limpiarNombre(datos.nombre)
      const archivo = crearArchivoEnCarpeta(carpeta, nombre, tipoMimeFinal(datos.tipoMime, nombre))
      anotarParcial(archivo.uri) // si la app se cierra ahora, se borra al volver a abrirla
      actual = { datos, archivo, escritura: new EscritorPorPartes(archivo), medidor, bytesRecibidos: 0 }
    } catch (error) {
      const motivo = motivoDeError(error)
      actual = { datos, archivo: null, escritura: null, medidor, bytesRecibidos: 0 }
      fallarLocal(`No se pudo crear el archivo: ${motivo}`, `El otro dispositivo no pudo crear el archivo: ${motivo}`)
    }
  }

  // Los chunks se escriben en bloques de 1MB: en memoria nunca hay más que eso.
  function escribirChunk(chunk: Buffer): void {
    if (!actual?.escritura || !corte.activo) return
    try {
      actual.escritura.agregar(chunk)
    } catch (error) {
      const motivo = motivoDeError(error)
      return fallarLocal(`No se pudo guardar el archivo: ${motivo}`, `El otro dispositivo no pudo guardar el archivo: ${motivo}`)
    }
    actual.bytesRecibidos += chunk.length
    actual.medidor.sumar(chunk.length)
  }

  function terminarArchivo(): void {
    if (!actual?.escritura) return
    const terminado = actual
    actual = null

    try {
      terminado.escritura!.terminar() // escribe el último bloque que quedó en memoria
    } catch (error) {
      borrar(terminado.archivo)
      const motivo = `No se pudo guardar el archivo: ${motivoDeError(error)}`
      terminado.medidor.terminar('error', motivo)
      confirmar(terminado.datos.id, motivo)
      return
    }

    // Integridad: el tamaño recibido debe ser exactamente el anunciado.
    if (terminado.bytesRecibidos !== terminado.datos.tamano) {
      borrar(terminado.archivo)
      terminado.medidor.terminar('error', 'El archivo llegó incompleto')
      confirmar(terminado.datos.id, 'El archivo llegó incompleto')
      return
    }
    terminado.medidor.terminar('completado')
    // Primero lo sacamos de la lista de incompletos y recién después confirmamos
    void olvidarParcial(terminado.archivo!.uri).then(() => confirmar(terminado.datos.id))
  }

  // Le avisamos al emisor si el archivo quedó guardado (o por qué no)
  function confirmar(id: string, error?: string): void {
    if (corte.activo && !socket.destroyed) socket.write(armarMensajeJson({ tipo: 'recibido', datos: { id, error } }))
  }

  function terminarLote(): void {
    corte.marcarTerminado()
    socket.end()
  }

  function responder(idsAceptados: string[]): void {
    if (!oferta) return
    const motivo = idsAceptados.length === 0 ? 'Rechazado por el usuario' : undefined
    const mensaje = armarMensajeJson({ tipo: 'respuesta', datos: { idLote: oferta.idLote, idsAceptados, motivo } })

    if (idsAceptados.length === 0) {
      corte.marcarTerminado()
      socket.end(mensaje)
      return
    }
    socket.write(mensaje)
    // Aceptado: desde acá tienen que llegar datos. Si pasan 10 s sin nada, la conexión se cortó.
    socket.setTimeout(TIEMPO_INACTIVIDAD_MS)
  }

  function cancelarDesdeAca(): void {
    if (!corte.activo) return
    corte.cortar('Cancelaste la recepción', 'cancelado')
    descartarActual('cancelado', 'Cancelaste la recepción')
    avisarYCerrar(socket, 'El otro dispositivo canceló la recepción', false)
  }

  // Falló algo de ESTE lado (sin espacio, sin permisos…): cortamos y le contamos al emisor por qué
  function fallarLocal(motivoLocal: string, motivoParaElOtro: string): void {
    if (!corte.activo) return
    corte.cortar(motivoLocal, 'error')
    descartarActual('error', motivoLocal)
    avisarYCerrar(socket, motivoParaElOtro)
  }

  // Si se corta a mitad de un archivo, no dejamos ese archivo roto en la carpeta.
  function descartarActual(tipo: TipoCorte, motivo: string): void {
    if (!actual) return
    const roto = actual
    actual = null
    borrar(roto.archivo)
    roto.medidor.terminar(tipo, motivo)
  }

  function alCerrarse(): void {
    desregistrar()
    if (corte.terminado) return
    corte.cortarPorRed() // si ya había un motivo (Wi-Fi caído, cancelación…) lo respeta
    const motivo = corte.motivo ?? 'Se perdió la conexión. Pedí que te lo vuelvan a enviar.'
    if (esperandoDecision) avisarOfertaCancelada()
    descartarActual(corte.tipo, motivo)
  }

  // Se cortó mientras el usuario veía el diálogo "¿Aceptás?": lo cerramos y mostramos por qué
  function avisarOfertaCancelada(): void {
    if (!oferta) return
    opciones.alCancelarOferta?.(oferta.idLote)
    for (const a of oferta.archivos) {
      new MedidorProgreso(
        { idTransferencia: a.id, idLote: oferta.idLote, nombre: a.nombre, direccion: 'recepcion', tamanoTotal: a.tamano },
        opciones.alProgreso
      ).terminar(corte.tipo, corte.motivo ?? 'Se perdió la conexión')
    }
  }
}

function borrar(archivo: File | null): void {
  try {
    if (archivo?.exists) archivo.delete()
    if (archivo) void olvidarParcial(archivo.uri)
  } catch {
    // si no se puede borrar, no rompemos la app por eso
  }
}

// Desde la PC (Windows) podría llegar "carpeta\\foto.jpg": nos quedamos solo con el nombre.
function limpiarNombre(nombre: string): string {
  return nombre.replace(/\\/g, '/').split('/').pop() || 'archivo'
}
