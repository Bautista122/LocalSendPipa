// Traduce los errores de red y de archivos a un texto que entienda cualquiera.
// react-native-tcp-socket no siempre trae error.code: a veces el código viene
// dentro del mensaje en inglés (por ejemplo "connect ECONNREFUSED ..."), así que buscamos en los dos.
const TEXTOS: Record<string, string> = {
  ETIMEDOUT: 'El otro dispositivo dejó de responder: puede que se haya desconectado de la red o apagado',
  ECONNRESET: 'El otro dispositivo cortó la conexión de golpe (¿se cerró la app o perdió la red?)',
  EPIPE: 'El otro dispositivo cortó la conexión de golpe (¿se cerró la app o perdió la red?)',
  ENETUNREACH: 'Tu red no está disponible: revisá el Wi-Fi',
  ENETDOWN: 'Tu red no está disponible: revisá el Wi-Fi',
  EHOSTUNREACH: 'No se llega al otro dispositivo: puede que se haya desconectado de la red',
  EHOSTDOWN: 'No se llega al otro dispositivo: puede que se haya desconectado de la red',
  ECONNREFUSED: 'El otro dispositivo no está aceptando conexiones (¿tiene la app abierta?)',
  ENOSPC: 'No hay espacio suficiente en el celular',
  EACCES: 'No hay permiso para escribir en la carpeta de destino',
  EPERM: 'No hay permiso para escribir en la carpeta de destino',
  ENOENT: 'El archivo ya no existe (¿se movió o se borró mientras se enviaba?)'
}

export const MENSAJE_SIN_WIFI = 'Se cortó el Wi-Fi de este celular. La transferencia se detuvo: volvé a conectarte y reintentá.'

export function errorConCodigo(codigo: string): Error & { code?: string } {
  const error: Error & { code?: string } = new Error(TEXTOS[codigo] ?? codigo)
  error.code = codigo
  return error
}

export function motivoDeError(error: unknown, porDefecto = 'Se perdió la conexión con el otro dispositivo'): string {
  if (!error) return porDefecto
  const codigo = (error as { code?: string }).code
  if (codigo && TEXTOS[codigo]) return TEXTOS[codigo]

  const mensaje = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const enMensaje = Object.keys(TEXTOS).find((c) => mensaje.includes(c))
  if (enMensaje) return TEXTOS[enMensaje]
  if (/no space/i.test(mensaje)) return TEXTOS.ENOSPC
  if (/broken pipe|connection reset/i.test(mensaje)) return TEXTOS.ECONNRESET
  if (/timed? ?out/i.test(mensaje)) return TEXTOS.ETIMEDOUT

  return mensaje || porDefecto
}

// Error que se origina en ESTE dispositivo y del que hay que avisarle al otro.
// Lleva dos textos porque cada lado lo ve desde su punto de vista.
export class ErrorConAviso extends Error {
  constructor(
    mensaje: string,
    public paraElOtro: string
  ) {
    super(mensaje)
  }
}
