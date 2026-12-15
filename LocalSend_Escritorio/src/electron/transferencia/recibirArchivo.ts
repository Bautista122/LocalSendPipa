import fs from 'node:fs'
import path from 'node:path'
import type net from 'node:net'
import type { AccionConflicto, ArchivoDeLote, OfertaLote, ProgresoTransferencia } from '../../compartido/tipos'
import { LectorDeSobres, armarMensajeJson, type MensajeControl } from '../../compartido/protocolo'
import { resolverConflicto, rutaDestinoSegura, yaExiste } from '../archivos/resolverConflicto'
import { MedidorProgreso } from './progreso'
import { TIEMPO_INACTIVIDAD_MS } from '../config/constantes'
import { Corte, MENSAJE_SIN_RED, avisarYCerrar, type TipoCorte } from './corte'
import { errorConCodigo, motivoDeError } from './errores'
import { registrarLote } from './activas'

// Mientras se recibe, el archivo se llama "foto.jpg.localsend-parcial".
// Recién cuando llegó COMPLETO se renombra a "foto.jpg".
// Así nunca queda un archivo roto con el nombre real: ni si se corta, ni si se cierra la app.
export const EXTENSION_PARCIAL = '.localsend-parcial'

export interface DecisionUsuario {
  idsAceptados: string[] // vacío = rechazar todo
  accionConflicto?: AccionConflicto // se aplica a todos los archivos que ya existan
}

export interface OpcionesRecepcion {
  carpetaDestino: () => string
  preguntarAlUsuario: (oferta: OfertaLote, idsExistentes: string[]) => Promise<DecisionUsuario>
  alProgreso: (progreso: ProgresoTransferencia) => void
  // El emisor canceló (o se cortó) mientras el diálogo de "¿Aceptás?" estaba abierto: hay que cerrarlo
  alCancelarOferta?: (idLote: string) => void
}

interface ArchivoEnCurso {
  datos: ArchivoDeLote
  ruta: string // ruta final
  rutaParcial: string // donde se escribe mientras llega
  escritura: fs.WriteStream
  medidor: MedidorProgreso
  bytesRecibidos: number
}

// Maneja UNA conexión entrante = UN lote de archivos.
export function atenderConexion(socket: net.Socket, opciones: OpcionesRecepcion): void {
  const corte = new Corte()
  corte.ipLocal = socket.localAddress
  let oferta: OfertaLote | null = null
  let accionConflicto: AccionConflicto = 'renombrar'
  let actual: ArchivoEnCurso | null = null
  let esperandoDecision = false
  let desregistrar = (): void => {}
  // Rutas finales "apartadas" por este lote: evita que dos archivos con el mismo nombre se pisen
  const reservadas = new Set<string>()

  const lector = new LectorDeSobres({
    alRecibirJson: (mensaje) => procesarControl(mensaje),
    alRecibirChunk: (chunk) => escribirChunk(chunk)
  })

  socket.setKeepAlive(true, 3000) // detecta la conexión muerta aunque no se esté mandando nada
  socket.on('data', (datos) => lector.agregar(datos))
  socket.on('error', (error) => {
    corte.ultimoError = error // se informa en 'close', que siempre viene después
  })
  socket.on('timeout', () => {
    corte.ultimoError = errorConCodigo('ETIMEDOUT')
    socket.destroy()
  })
  socket.on('close', () => alCerrarse())

  // Si se cae NUESTRA red, cortamos enseguida: el archivo a medias se borra y aparece la alerta
  corte.vigilarRed(() => {
    if (esperandoDecision) avisarOfertaCancelada(corte.tipo, corte.motivo ?? MENSAJE_SIN_RED)
    descartarActual(corte.tipo, corte.motivo ?? MENSAJE_SIN_RED)
    avisarYCerrar(socket, 'Al otro dispositivo se le desconectó la red', true)
  })

  function procesarControl(mensaje: MensajeControl): void {
    if (!corte.activo) return // después de cancelar, lo que siga llegando se ignora
    if (mensaje.tipo === 'oferta') void recibirOferta(mensaje.datos)
    if (mensaje.tipo === 'inicio-archivo') empezarArchivo(mensaje.datos.id)
    if (mensaje.tipo === 'fin-archivo') terminarArchivo()
    if (mensaje.tipo === 'fin-lote') terminarLote()
    if (mensaje.tipo === 'cancelar') {
      // El emisor canceló o tuvo un error: nos manda el motivo
      corte.cortar(mensaje.datos.motivo, mensaje.datos.esError ? 'error' : 'cancelado')
      socket.destroy() // 'close' se encarga de borrar el archivo a medias
    }
  }

  async function recibirOferta(datos: OfertaLote): Promise<void> {
    oferta = datos
    desregistrar = registrarLote('recepcion', datos.idLote, () =>
      cancelarDesdeAca('Cancelaste la recepción', 'El otro dispositivo canceló la recepción')
    )

    const carpeta = opciones.carpetaDestino()
    const idsExistentes = datos.archivos
      .filter((a) => yaExiste(rutaDestinoSegura(carpeta, a.nombre)))
      .map((a) => a.id)

    // NO pausamos el socket mientras el usuario decide: el emisor no manda datos
    // hasta tener respuesta, pero sí puede mandar "cancelar", y nos tiene que llegar.
    esperandoDecision = true
    let decision: DecisionUsuario
    try {
      decision = await opciones.preguntarAlUsuario(datos, idsExistentes)
    } finally {
      esperandoDecision = false
    }
    if (!corte.activo) return // se canceló o se cortó mientras el diálogo estaba abierto

    accionConflicto = decision.accionConflicto ?? 'renombrar'
    // Si eligió "omitir", los que ya existen no se piden: el emisor ni los manda.
    const aceptados = decision.idsAceptados.filter(
      (id) => !(accionConflicto === 'omitir' && idsExistentes.includes(id))
    )
    responder(aceptados)
  }

  function empezarArchivo(id: string): void {
    const datos = oferta?.archivos.find((a) => a.id === id)
    if (!oferta || !datos) return

    // La ruta final se resuelve recién ahora, así dos archivos del mismo lote
    // con el mismo nombre no se pisan entre sí.
    let ruta =
      resolverConflicto(rutaDestinoSegura(opciones.carpetaDestino(), datos.nombre), accionConflicto) ??
      rutaDestinoSegura(opciones.carpetaDestino(), datos.nombre)
    if (accionConflicto !== 'reemplazar') ruta = evitarReservadas(ruta)
    reservadas.add(ruta)

    const rutaParcial = ruta + EXTENSION_PARCIAL
    // createWriteStream escribe por partes: nunca tenemos el archivo entero en RAM.
    const escritura = fs.createWriteStream(rutaParcial)
    // Sin este listener, un disco lleno haría que se cierre toda la app
    escritura.on('error', (error) => fallarPorDisco(error))

    actual = {
      datos,
      ruta,
      rutaParcial,
      escritura,
      medidor: new MedidorProgreso(
        { idTransferencia: id, idLote: oferta.idLote, nombre: datos.nombre, direccion: 'recepcion', tamanoTotal: datos.tamano },
        opciones.alProgreso
      ),
      bytesRecibidos: 0
    }
  }

  function escribirChunk(chunk: Buffer): void {
    if (!actual || !corte.activo) return
    const enCurso = actual
    enCurso.bytesRecibidos += chunk.length
    enCurso.medidor.sumar(chunk.length)

    // Backpressure: si el disco va más lento que la red, write() devuelve false.
    // Pausamos el socket hasta que el disco se ponga al día ('drain').
    if (!enCurso.escritura.write(chunk)) {
      socket.pause()
      enCurso.escritura.once('drain', () => socket.resume())
    }
  }

  function terminarArchivo(): void {
    if (!actual) return
    const terminado = actual
    actual = null
    // Si la conexión quedó pausada porque el disco iba lento, la reanudamos acá:
    // después de end() el archivo ya no emite 'drain' y quedaría trabada para siempre
    socket.resume()

    terminado.escritura.end((errorAlCerrar?: Error | null) => {
      const descartar = (motivo: string): void => {
        fs.rm(terminado.rutaParcial, { force: true }, () => {})
        reservadas.delete(terminado.ruta)
        terminado.medidor.terminar('error', motivo)
        confirmar(terminado.datos.id, motivo)
      }

      if (errorAlCerrar) return descartar(`No se pudo guardar el archivo: ${motivoDeError(errorAlCerrar)}`)
      // Prueba de integridad: el peso recibido tiene que ser exactamente el anunciado.
      if (terminado.bytesRecibidos !== terminado.datos.tamano) return descartar('El archivo llegó incompleto')

      // Llegó completo: recién ahora toma su nombre real
      fs.rename(terminado.rutaParcial, terminado.ruta, (error) => {
        if (error) return descartar(`No se pudo guardar el archivo: ${motivoDeError(error)}`)
        reservadas.delete(terminado.ruta)
        terminado.medidor.terminar('completado')
        confirmar(terminado.datos.id)
      })
    })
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
    // Aceptado: desde acá tienen que llegar datos. Si pasan X segundos sin nada, la conexión se cortó.
    socket.setTimeout(TIEMPO_INACTIVIDAD_MS)
  }

  // Botón "Cancelar" de la interfaz
  function cancelarDesdeAca(motivoLocal: string, motivoParaElOtro: string): void {
    if (!corte.activo) return
    corte.cortar(motivoLocal, 'cancelado')
    descartarActual('cancelado', motivoLocal)
    avisarYCerrar(socket, motivoParaElOtro)
  }

  // Disco lleno, sin permisos, etc.: cortamos y le contamos al emisor por qué
  function fallarPorDisco(error: Error): void {
    if (!corte.activo) return
    const motivo = motivoDeError(error)
    corte.cortar(`No se pudo guardar el archivo: ${motivo}`, 'error')
    descartarActual('error', corte.motivo ?? motivo)
    avisarYCerrar(socket, `El otro dispositivo no pudo guardar el archivo: ${motivo}`, true)
  }

  // Borra el archivo a medias: no queda nada roto en la carpeta
  function descartarActual(tipo: TipoCorte, motivo: string): void {
    if (!actual) return
    const roto = actual
    actual = null
    reservadas.delete(roto.ruta)

    // En Windows no se puede borrar un archivo que sigue abierto: esperamos a que se cierre
    const borrar = (): void => fs.rm(roto.rutaParcial, { force: true }, () => {})
    if (roto.escritura.closed) borrar()
    else roto.escritura.once('close', borrar)
    roto.escritura.destroy()

    roto.medidor.terminar(tipo, motivo)
  }

  function alCerrarse(): void {
    desregistrar()
    if (corte.terminado) return
    corte.cortarPorRed() // si ya había un motivo (cancelación, disco lleno…) lo respeta
    const motivo = corte.motivo ?? 'Se perdió la conexión'

    if (esperandoDecision) avisarOfertaCancelada(corte.tipo, motivo)
    descartarActual(corte.tipo, motivo)
  }

  // Se cortó mientras el usuario veía el diálogo: lo cerramos y mostramos por qué
  function avisarOfertaCancelada(tipo: TipoCorte, motivo: string): void {
    if (!oferta) return
    opciones.alCancelarOferta?.(oferta.idLote)
    for (const a of oferta.archivos) {
      new MedidorProgreso(
        { idTransferencia: a.id, idLote: oferta.idLote, nombre: a.nombre, direccion: 'recepcion', tamanoTotal: a.tamano },
        opciones.alProgreso
      ).terminar(tipo, motivo)
    }
  }

  function evitarReservadas(ruta: string): string {
    if (!reservadas.has(ruta)) return ruta
    const { dir, name, ext } = path.parse(ruta)
    for (let n = 2; ; n++) {
      const candidata = path.join(dir, `${name} (${n})${ext}`)
      if (!reservadas.has(candidata) && !fs.existsSync(candidata)) return candidata
    }
  }
}

// Si la app se cerró de golpe a mitad de una recepción, puede haber quedado algún
// ".localsend-parcial". Se llama al arrancar el servidor y los borra.
export async function limpiarParciales(carpeta: string): Promise<void> {
  try {
    const nombres = await fs.promises.readdir(carpeta)
    await Promise.all(
      nombres
        .filter((n) => n.endsWith(EXTENSION_PARCIAL))
        .map((n) => fs.promises.rm(path.join(carpeta, n), { force: true }))
    )
  } catch {
    // La carpeta no existe todavía o no se puede leer: no hay nada que limpiar
  }
}