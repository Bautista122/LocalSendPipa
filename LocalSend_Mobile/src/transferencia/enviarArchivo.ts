import TcpSocket from 'react-native-tcp-socket'
import { File } from 'expo-file-system'
import { Buffer } from 'buffer'
import type { Dispositivo, OfertaLote, ProgresoTransferencia, Remitente, RespuestaLote } from '../compartido/tipos'
import { LectorDeSobres, armarMensajeChunk, armarMensajeJson } from '../compartido/protocolo'
import { generarId } from '../compartido/alias'
import { TAMANO_CHUNK, TIEMPO_CONFIRMACION_MS, TIEMPO_ESPERA_RESPUESTA_MS, TIEMPO_INACTIVIDAD_MS } from '../config/constantes'
import { MedidorProgreso } from './progreso'
import { registrarLote } from './activas'
import { Corte, avisarYCerrar } from './corte'
import { ErrorConAviso, errorConCodigo, motivoDeError } from './errores'

type Socket = ReturnType<typeof TcpSocket.createConnection>

const TIEMPO_CONEXION_MS = 8000

export interface ArchivoElegido {
  uri: string
  nombre: string
  tamano: number
  tipoMime: string
}

interface DatosEnvio {
  archivos: ArchivoElegido[]
  destino: Dispositivo
  remitente: Remitente
  // Avisa el progreso de cada archivo, identificado por su uri
  alProgreso: (uri: string, progreso: ProgresoTransferencia) => void
}

// Envía VARIOS archivos por UNA sola conexión, con UNA sola oferta.
// Devuelve las uris que llegaron completas (para no reenviarlas si se reintenta).
// Si se corta el Wi-Fi o hay un error, la subida se detiene en el acto y cada archivo
// pendiente queda en 'error' con el motivo (que la pantalla muestra en una alerta).
export async function enviarLote({ archivos, destino, remitente, alProgreso }: DatosEnvio): Promise<Set<string>> {
  const idLote = generarId()
  const completados = new Set<string>()
  // El peso se mide de nuevo justo antes de enviar, leyendo el archivo real.
  // Así un archivo que quedó seleccionado de antes nunca viaja anunciado como "0 B".
  const preparados = archivos.map((archivo) => {
    const id = generarId()
    const tamano = pesoActual(archivo.uri)
    const medidor = new MedidorProgreso(
      { idTransferencia: id, idLote, nombre: archivo.nombre, direccion: 'envio', tamanoTotal: tamano ?? 0 },
      (progreso) => alProgreso(archivo.uri, progreso)
    )
    return { ...archivo, tamano: tamano ?? 0, id, medidor, disponible: tamano !== null }
  })

  // Si un archivo ya no existe (por ejemplo, se borró de la caché), avisamos y no lo ofrecemos
  preparados
    .filter((a) => !a.disponible)
    .forEach((a) => a.medidor.terminar('error', 'El archivo ya no está disponible. Volvé a elegirlo.'))
  const conId = preparados.filter((a) => a.disponible)
  if (conId.length === 0) return completados

  const oferta: OfertaLote = {
    idLote,
    remitente,
    archivos: conId.map(({ id, nombre, tamano, tipoMime }) => ({ id, nombre, tamano, tipoMime }))
  }

  const corte = new Corte()
  let socket: Socket | null = null

  // Botón "Cancelar" de la pantalla
  const desregistrar = registrarLote('envio', idLote, () => {
    if (!corte.activo) return
    corte.cortar('Cancelaste el envío', 'cancelado')
    avisarYCerrar(socket, `${remitente.alias} canceló el envío`, false)
  })

  try {
    conId.forEach((a) => a.medidor.terminar('esperando'))
    const conexion = conectar(destino)
    // Si cancelan mientras se conecta, la conexión que llega tarde se cierra sola
    conexion.then((s) => !corte.activo && s.destroy(), () => {})
    socket = await corte.esperar(conexion)
    const s = socket

    // Desde que hay conexión vigilamos el Wi-Fi: si se cae, se corta todo al instante con un mensaje claro
    corte.vigilarWifi(() => avisarYCerrar(s, 'Al otro dispositivo se le cortó el Wi-Fi'))

    const { respuesta, confirmacion } = escucharAlReceptor(s, corte)
    s.write(armarMensajeJson({ tipo: 'oferta', datos: oferta }))

    // HANDSHAKE: no mandamos ni un byte hasta que el otro acepte.
    const { idsAceptados, motivo } = await corte.esperar(respuesta)
    const aceptados = new Set(idsAceptados)

    // Desde acá los datos tienen que fluir: si pasan 10 s sin actividad, la conexión se cortó
    s.setTimeout(TIEMPO_INACTIVIDAD_MS)

    for (const archivo of conId) {
      if (!aceptados.has(archivo.id)) {
        archivo.medidor.terminar('rechazado', motivo ?? 'No aceptado')
        completados.add(archivo.uri) // no aceptado = no hay que reintentarlo
        continue
      }
      s.write(armarMensajeJson({ tipo: 'inicio-archivo', datos: { id: archivo.id } }))
      await enviarPorChunks(s, archivo.uri, archivo.medidor, corte)
      // No damos el archivo por enviado hasta que el receptor confirme que lo guardó entero
      const confirmado = confirmacion(archivo.id)
      s.write(armarMensajeJson({ tipo: 'fin-archivo', datos: { id: archivo.id } }))
      s.setTimeout(TIEMPO_CONFIRMACION_MS)
      const falla = await corte.esperar(confirmado)
      if (falla) throw new ErrorConAviso(`El otro dispositivo no pudo guardar el archivo: ${falla}`, falla)
      s.setTimeout(TIEMPO_INACTIVIDAD_MS)
      archivo.medidor.terminar('completado')
      completados.add(archivo.uri)
    }

    // Marcamos "terminado" ANTES de cerrar: el cierre normal ya no es un error
    corte.marcarTerminado()
    s.end(armarMensajeJson({ tipo: 'fin-lote', datos: { idLote } }))
  } catch (error) {
    if (corte.activo) {
      // El problema nació ACÁ (no se pudo leer el archivo, no respondieron a tiempo…):
      // se lo contamos al otro para que no quede con un archivo a medias sin saber por qué.
      const motivo = motivoDeError(error)
      corte.cortar(motivo, 'error')
      avisarYCerrar(socket, error instanceof ErrorConAviso ? error.paraElOtro : `Falló el envío del otro lado: ${motivo}`)
    }
    // Los que no llegaron a completarse quedan en error (o cancelados), con el motivo real
    conId.forEach((a) => a.medidor.terminarSiSigueAbierto(corte.tipo, corte.motivo ?? undefined))
  } finally {
    desregistrar()
  }
  return completados
}

function conectar(destino: Dispositivo): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = TcpSocket.createConnection({ host: destino.ip, port: destino.puertoTcp }, () => {
      clearTimeout(limite)
      socket.setKeepAlive(true, 3000) // detecta la conexión muerta aunque no se esté mandando nada
      resolve(socket)
    })
    // Si el otro está apagado, connect puede quedar colgado mucho tiempo
    const limite = setTimeout(() => {
      socket.destroy()
      reject(new Error(`No se pudo conectar con ${destino.alias}: ${motivoDeError(errorConCodigo('EHOSTUNREACH'))}`))
    }, TIEMPO_CONEXION_MS)
    socket.once('error', (error) => {
      clearTimeout(limite)
      reject(new Error(`No se pudo conectar con ${destino.alias}: ${motivoDeError(error)}`))
    })
  })
}

// Escucha al receptor durante TODA la conexión (no solo en el handshake):
// así nos enteramos si cancela o falla a mitad de camino, y por qué.
function escucharAlReceptor(socket: Socket, corte: Corte) {
  const confirmaciones = new Map<string, (error?: string) => void>()
  const confirmacion = (id: string): Promise<string | undefined> => new Promise((r) => confirmaciones.set(id, r))

  const respuesta = new Promise<RespuestaLote>((resolve, reject) => {
    const limite = setTimeout(
      () => reject(new ErrorConAviso('El otro dispositivo no respondió a tiempo', 'Se agotó el tiempo para responder la solicitud')),
      TIEMPO_ESPERA_RESPUESTA_MS
    )

    const lector = new LectorDeSobres({
      alRecibirJson: (mensaje) => {
        if (mensaje.tipo === 'respuesta') {
          clearTimeout(limite)
          resolve(mensaje.datos)
        }
        if (mensaje.tipo === 'recibido') confirmaciones.get(mensaje.datos.id)?.(mensaje.datos.error)
        if (mensaje.tipo === 'cancelar') {
          clearTimeout(limite)
          corte.cortar(mensaje.datos.motivo, mensaje.datos.esError ? 'error' : 'cancelado')
          socket.destroy()
        }
      },
      alRecibirChunk: () => {}
    })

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
    socket.on('close', () => {
      clearTimeout(limite)
      corte.cortarPorRed() // si ya había un motivo (Wi-Fi caído, cancelación) o terminó bien, no hace nada
    })
  })

  return { respuesta, confirmacion }
}

// CHUNKING: abrimos el archivo y leemos de a 64KB con readBytes().
// Nunca cargamos el archivo entero en memoria, pese lo que pese.
async function enviarPorChunks(socket: Socket, uri: string, medidor: MedidorProgreso, corte: Corte): Promise<void> {
  let lectura: ReturnType<File['open']>
  try {
    lectura = new File(uri).open()
  } catch (error) {
    throw new ErrorConAviso(`No se pudo abrir el archivo: ${motivoDeError(error)}`, 'El otro dispositivo no pudo abrir el archivo')
  }

  try {
    while (true) {
      // Se cortó el Wi-Fi, el receptor canceló o se cerró la conexión: dejamos de subir YA
      if (!corte.activo) throw new Error(corte.motivo ?? 'Transferencia cortada')

      let bytes: Uint8Array
      try {
        bytes = lectura.readBytes(TAMANO_CHUNK)
      } catch (error) {
        const motivo = motivoDeError(error)
        throw new ErrorConAviso(`No se pudo leer el archivo: ${motivo}`, `El otro dispositivo no pudo leer el archivo: ${motivo}`)
      }
      if (bytes.length === 0) break

      const hayLugar = socket.write(armarMensajeChunk(Buffer.from(bytes)))
      medidor.sumar(bytes.length)

      // Backpressure: si el buffer del socket está lleno, esperamos 'drain'
      // (si mientras tanto se corta, corte.esperar sale con error).
      // Si no, cedemos un instante al hilo de JS para que la UI no se trabe.
      if (!hayLugar) await corte.esperar(new Promise<void>((r) => socket.once('drain', () => r())))
      else await new Promise((r) => setTimeout(r, 0))
    }
  } finally {
    lectura.close()
  }
}

// Peso real del archivo en bytes, o null si ya no existe
function pesoActual(uri: string): number | null {
  try {
    const archivo = new File(uri)
    return archivo.exists ? archivo.size ?? 0 : null
  } catch {
    return null
  }
}
