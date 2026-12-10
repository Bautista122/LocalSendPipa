import { ipcMain } from 'electron'
import type { ProgresoTransferencia } from '../../compartido/tipos'
import { CANALES } from '../ipc'

type Direccion = ProgresoTransferencia['direccion']

// Lotes en curso que se pueden cancelar desde la interfaz.
// La clave lleva la dirección porque si te mandás algo a vos mismo,
// el envío y la recepción tienen el mismo idLote.
const activas = new Map<string, () => void>()

export function registrarLote(direccion: Direccion, idLote: string, cancelar: () => void): () => void {
  const clave = `${direccion}:${idLote}`
  activas.set(clave, cancelar)
  return () => {
    if (activas.get(clave) === cancelar) activas.delete(clave)
  }
}

export function cancelarLote(direccion: Direccion, idLote: string): boolean {
  const cancelar = activas.get(`${direccion}:${idLote}`)
  cancelar?.()
  return Boolean(cancelar)
}

// Botón "Cancelar" de la vista -> llega acá por IPC.
// Se registra solo al cargarse este archivo (lo importan enviarArchivo y recibirArchivo),
// así no hace falta tocar main/index.ts.
ipcMain.handle(CANALES.cancelarLote, (_evento, idLote: string, direccion: Direccion) => cancelarLote(direccion, idLote))