import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { ArchivoDeLote, Dispositivo, OfertaLote, ProgresoTransferencia, Remitente, RespuestaLote } from '../../compartido/tipos'
import { LectorDeSobres, armarMensajeChunk, armarMensajeJson } from '../../compartido/protocolo'
import { generarId } from '../../compartido/alias'
import { tipoMimePorNombre } from '../../compartido/tiposMime'
import { TAMANO_CHUNK, TIEMPO_CONFIRMACION_MS, TIEMPO_ESPERA_RESPUESTA_MS, TIEMPO_INACTIVIDAD_MS } from '../config/constantes'
import { MedidorProgreso } from './progreso'
import { Corte, avisarYCerrar } from './corte'
import { ErrorConAviso, errorConCodigo, motivoDeError } from './errores'
import { registrarLote } from './activas'

const TIEMPO_CONEXION_MS = 8000

interface DatosEnvio {
  rutas: string[]
  destino: Dispositivo
  remitente: Remitente
  alProgreso: (progreso: ProgresoTransferencia) => void
}

interface ArchivoAEnviar extends ArchivoDeLote {
  ruta: string
  medidor: MedidorProgreso
}

// Envía VARIOS archivos por UNA sola conexión, con UNA sola oferta.
// El receptor ve un único diálogo y elige cuáles acepta.
// Se puede cancelar desde que aparece "Esperando que acepte" hasta el último byte,
// y si el receptor cancela, nos llega su motivo.
export async function enviarLote({ rutas, destino, remitente, alProgreso }: DatosEnvio): Promise<void> {
  const idLote = generarId()
  const archivos = await prepararArchivos(rutas, idLote, alProgreso)
  const oferta: OfertaLote = {
    idLote,
    remitente,
    archivos: archivos.map(({ id, nombre, tamano, tipoMime }) => ({ id, nombre, tamano, tipoMime }))
  }

  archivos.forEach((a) => a.medidor.terminar('esperando'))

  const corte = new Corte()
  let socket: net.Socket | null = null

  // Botón "Cancelar" de la interfaz
  const desregistrar = registrarLote('envio', idLote, () => {
    if (!corte.activo) return
    corte.cortar('Cancelaste el envío', 'cancelado')
    avisarYCerrar(socket, `${remitente.alias} canceló el envío`)
  })

  try {
    const conexion = conectar(destino)
    // Si cancelan mientras se conecta, la conexión que llega tarde se cierra sola
    conexion.then((s) => !corte.activo && s.destroy(), () => {})
    socket = await corte.esperar(conexion)
    const s = socket
    corte.ipLocal = s.localAddress
    // Si se cae nuestra red a mitad de camino, la subida se corta enseguida (sin esperar el timeout)
    corte.vigilarRed(() => avisarYCerrar(s, `A ${remitente.alias} se le desconectó la red`, true))

    const { respuesta, confirmacion } = escucharAlReceptor(s, corte)
    s.write(armarMensajeJson({ tipo: 'oferta', datos: oferta }))

    // HANDSHAKE: el envío se detiene acá hasta que el receptor acepte o rechace.
    const { idsAceptados, motivo } = await corte.esperar(respuesta)
    const aceptados = new Set(idsAceptados)

    if (aceptados.size === 0) {
      archivos.forEach((a) => a.medidor.terminar('rechazado', motivo ?? 'No aceptado'))
      corte.marcarTerminado()
      s.end()
      return
    }

    // Desde acá los datos tienen que fluir: si pasan X segundos sin actividad, la conexión se cortó
    s.setTimeout(TIEMPO_INACTIVIDAD_MS)

    for (const archivo of archivos) {
      if (!aceptados.has(archivo.id)) {
        archivo.medidor.terminar('rechazado', motivo ?? 'No aceptado')
        continue
      }
      s.write(armarMensajeJson({ tipo: 'inicio-archivo', datos: { id: archivo.id } }))
      await enviarPorChunks(s, archivo, corte)
      // No damos el archivo por enviado hasta que el receptor confirme que lo guardó entero
      const confirmado = confirmacion(archivo.id)
      s.write(armarMensajeJson({ tipo: 'fin-archivo', datos: { id: archivo.id } }))
      s.setTimeout(TIEMPO_CONFIRMACION_MS)
      const falla = await corte.esperar(confirmado)
      if (falla) throw new ErrorConAviso(`El otro dispositivo no pudo guardar el archivo: ${falla}`, falla)
      s.setTimeout(TIEMPO_INACTIVIDAD_MS)
      archivo.medidor.terminar('completado')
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
      avisarYCerrar(socket, error instanceof ErrorConAviso ? error.paraElOtro : `Falló el envío del otro lado: ${motivo}`, true)
    }
    // Los que no llegaron a completarse quedan cancelados o en error, con el motivo real
    archivos.forEach((a) => a.medidor.terminarSiSigueAbierto(corte.tipo, corte.motivo ?? undefined))
    // Si mandamos el aviso de cancelar, avisarYCerrar se encarga de cerrar después de que salga
    if (socket && !socket.writableEnded) socket.destroy()
  } finally {
    desregistrar()
  }
}

async function prepararArchivos(
  rutas: string[],
  idLote: string,
  alProgreso: DatosEnvio['alProgreso']
): Promise<ArchivoAEnviar[]> {
  return Promise.all(
    rutas.map(async (ruta) => {
      const { size } = await fs.promises.stat(ruta)
      const id = generarId()
      const nombre = path.basename(ruta)
      return {
        id,
        ruta,
        nombre,
        tamano: size,
        tipoMime: tipoMimePorNombre(nombre),
        medidor: new MedidorProgreso({ idTransferencia: id, idLote, nombre, direccion: 'envio', tamanoTotal: size }, alProgreso)
      }
    })
  )
}

function conectar(destino: Dispositivo): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(destino.puertoTcp, destino.ip)
    // Sin esto, si el otro está apagado, connect puede quedar colgado más de 20 segundos
    const noConecta = (): void => {
      socket.destroy(errorConCodigo('EHOSTUNREACH'))
    }
    socket.setTimeout(TIEMPO_CONEXION_MS, noConecta)
    socket.once('connect', () => {
      socket.setTimeout(0)
      socket.off('timeout', noConecta) // si no, más adelante pisaría el motivo real del timeout
      socket.setKeepAlive(true, 3000) // detecta la conexión muerta aunque no se esté mandando nada
      resolve(socket)
    })
    socket.once('error', (error) => reject(new Error(`No se pudo conectar con ${destino.alias}: ${motivoDeError(error)}`)))
  })
}

// Escucha al receptor durante TODA la conexión (no solo en el handshake):
// así nos enteramos si cancela a mitad de camino, y por qué.
function escucharAlReceptor(socket: net.Socket, corte: Corte) {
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

    socket.on('data', (datos) => lector.agregar(datos))
    socket.on('error', (error) => {
      corte.ultimoError = error // se informa en 'close', que siempre viene después
    })
    socket.on('timeout', () => {
      corte.ultimoError = errorConCodigo('ETIMEDOUT')
      socket.destroy()
    })
    socket.on('close', () => {
      clearTimeout(limite)
      corte.cortarPorRed() // si ya había un motivo (cancelación) o terminó bien, no hace nada
    })
  })

  return { respuesta, confirmacion }
}

// STREAMS: createReadStream lee el archivo de a TAMANO_CHUNK.
// Aunque el archivo pese 10GB, en memoria solo hay un chunk por vez.
async function enviarPorChunks(socket: net.Socket, archivo: ArchivoAEnviar, corte: Corte): Promise<void> {
  const lectura = fs.createReadStream(archivo.ruta, { highWaterMark: TAMANO_CHUNK })

  try {
    for await (const chunk of lectura) {
      if (!corte.activo) throw new Error(corte.motivo ?? 'Transferencia cortada')
      const hayLugar = socket.write(armarMensajeChunk(chunk as Buffer))
      archivo.medidor.sumar((chunk as Buffer).length)

      // Backpressure: si la red va más lenta que el disco, esperamos a que se vacíe.
      // Si mientras tanto se corta o cancelan, corte.esperar sale con error.
      if (!hayLugar) await corte.esperar(new Promise((r) => socket.once('drain', r)))
    }
  } catch (error) {
    if (corte.activo) {
      // Falló la LECTURA del archivo (se borró, se desconectó el pendrive…)
      const motivo = motivoDeError(error)
      throw new ErrorConAviso(`No se pudo leer el archivo: ${motivo}`, `El otro dispositivo no pudo leer el archivo: ${motivo}`)
    }
    throw error
  } finally {
    lectura.destroy()
  }
}