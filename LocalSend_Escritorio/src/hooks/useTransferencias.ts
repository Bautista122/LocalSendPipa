import { useEffect, useRef, useState } from 'react'
import type { ProgresoTransferencia } from '../compartido/tipos'
import { api } from '../services/api'

export interface Interrupcion {
  nombre: string
  mensaje: string
  tipo: 'error' | 'cancelado'
  direccion: ProgresoTransferencia['direccion']
}

const enCurso = (t: ProgresoTransferencia) =>
  t.estado === 'enviando' || t.estado === 'recibiendo' || t.estado === 'esperando'

// Si te mandás algo a vos mismo, envío y recepción comparten idLote: por eso la clave lleva la dirección
const claveLote = (t: Pick<ProgresoTransferencia, 'direccion' | 'idLote'>) => `${t.direccion}:${t.idLote}`

// Guarda el último progreso de cada transferencia (por id) y separa enviados de recibidos.
// Además detecta:
// - un lote NUEVO que empieza a recibirse (para llevar al usuario a la pantalla "Recibir")
// - una transferencia que se corta o que el OTRO cancela (para mostrar la alerta con el motivo)
export function useTransferencias() {
  const [transferencias, setTransferencias] = useState<Record<string, ProgresoTransferencia>>({})
  const [interrupcion, setInterrupcion] = useState<Interrupcion | null>(null)
  const [loteRecibiendo, setLoteRecibiendo] = useState<string | null>(null)
  const lotesAvisados = useRef(new Set<string>()) // una sola alerta por lote, aunque fallen varios archivos
  const lotesRecibidos = useRef(new Set<string>())

  useEffect(() => {
    return api.alCambiarProgreso((progreso) => {
      setTransferencias((anteriores) => ({ ...anteriores, [progreso.idTransferencia]: progreso }))

      if (progreso.direccion === 'recepcion' && !lotesRecibidos.current.has(progreso.idLote)) {
        lotesRecibidos.current.add(progreso.idLote)
        setLoteRecibiendo(progreso.idLote)
      }

      const seCorto = progreso.estado === 'error' || progreso.estado === 'cancelado'
      if (seCorto && !lotesAvisados.current.has(claveLote(progreso))) {
        lotesAvisados.current.add(claveLote(progreso))
        setInterrupcion({
          nombre: progreso.nombre,
          mensaje: progreso.mensajeError ?? 'Error desconocido',
          tipo: progreso.estado === 'cancelado' ? 'cancelado' : 'error',
          direccion: progreso.direccion
        })
      }
    })
  }, [])

  // Cancela todo el lote de esa transferencia. Como lo canceló el propio usuario,
  // no le mostramos la alerta (ya sabe lo que pasó): la fila queda en "Cancelado".
  function cancelar(t: ProgresoTransferencia): void {
    lotesAvisados.current.add(claveLote(t))
    void api.cancelarLote(t.idLote, t.direccion)
  }

  // Cada pantalla limpia SOLO lo suyo: "Recibir" no borra lo enviado y al revés
  function limpiarTerminadas(direccion: ProgresoTransferencia['direccion']): void {
    setTransferencias((anteriores) =>
      Object.fromEntries(Object.entries(anteriores).filter(([, t]) => t.direccion !== direccion || enCurso(t)))
    )
  }

  const todas = Object.values(transferencias)

  return {
    enviados: todas.filter((t) => t.direccion === 'envio'),
    recibidos: todas.filter((t) => t.direccion === 'recepcion'),
    limpiarTerminadas,
    cancelar,
    interrupcion,
    cerrarInterrupcion: () => setInterrupcion(null),
    loteRecibiendo
  }
}