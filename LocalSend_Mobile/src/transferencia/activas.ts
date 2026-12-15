import type { ProgresoTransferencia } from '../compartido/tipos'

type Direccion = ProgresoTransferencia['direccion']

// Lotes en curso que se pueden cancelar desde la pantalla (igual que en el escritorio).
// La clave lleva la dirección porque si te mandás algo a vos mismo comparten idLote.
const activas = new Map<string, () => void>()

export function registrarLote(direccion: Direccion, idLote: string, cancelar: () => void): () => void {
  const clave = `${direccion}:${idLote}`
  activas.set(clave, cancelar)
  return () => {
    if (activas.get(clave) === cancelar) activas.delete(clave)
  }
}

export function cancelarLote(direccion: Direccion, idLote: string): void {
  activas.get(`${direccion}:${idLote}`)?.()
}
