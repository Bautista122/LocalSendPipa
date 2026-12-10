// Traduce los errores de red y de disco a un texto que entienda cualquiera.
// Node identifica cada error con un código (error.code): con eso sabemos QUÉ pasó.
const TEXTOS: Record<string, string> = {
  ETIMEDOUT: 'El otro dispositivo dejó de responder: puede que se haya desconectado de la red o apagado',
  ECONNRESET: 'El otro dispositivo cortó la conexión de golpe (¿se cerró la app o perdió la red?)',
  EPIPE: 'El otro dispositivo cortó la conexión de golpe (¿se cerró la app o perdió la red?)',
  ENETUNREACH: 'Tu red no está disponible: revisá el cable de red o el Wi-Fi',
  ENETDOWN: 'Tu red no está disponible: revisá el cable de red o el Wi-Fi',
  EHOSTUNREACH: 'No se llega al otro dispositivo: puede que se haya desconectado de la red',
  EHOSTDOWN: 'No se llega al otro dispositivo: puede que se haya desconectado de la red',
  ECONNREFUSED: 'El otro dispositivo no está aceptando conexiones (¿tiene la app abierta?)',
  ENOSPC: 'No hay espacio suficiente en el disco',
  EDQUOT: 'No hay espacio suficiente en el disco',
  EACCES: 'No hay permiso para escribir en la carpeta de destino',
  EPERM: 'No hay permiso para escribir en la carpeta de destino',
  EROFS: 'La carpeta de destino es de solo lectura',
  EBUSY: 'El archivo está siendo usado por otro programa',
  ENOENT: 'El archivo ya no existe (¿se movió o se borró mientras se enviaba?)'
}

export function errorConCodigo(codigo: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(TEXTOS[codigo] ?? codigo)
  error.code = codigo
  return error
}

export function motivoDeError(error: unknown, porDefecto = 'Se perdió la conexión con el otro dispositivo'): string {
  if (!error) return porDefecto
  const codigo = (error as NodeJS.ErrnoException).code
  if (codigo && TEXTOS[codigo]) return TEXTOS[codigo]
  if (codigo) return `Error del sistema (${codigo})` // sin mostrar rutas internas ni textos en inglés
  if (error instanceof Error && error.message) return error.message
  return porDefecto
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