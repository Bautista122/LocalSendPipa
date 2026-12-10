import { TriangleAlert } from 'lucide-react'
import type { Interrupcion } from '../hooks/useTransferencias'

interface Props extends Interrupcion {
  alCerrar: () => void
}

// Aviso que aparece cuando una transferencia se corta a mitad de camino
// (por ejemplo, si alguien se desconecta del Wi-Fi). Así no queda la barra congelada sin explicación.
export function AlertaInterrupcion({ nombre, mensaje, tipo, direccion, alCerrar }: Props) {
  const despues =
    direccion === 'envio'
      ? 'La subida se detuvo. Volvé a enviarlo cuando la conexión vuelva.'
      : 'El archivo incompleto se borró. Pedí que te lo vuelvan a enviar cuando la conexión vuelva.'

  return (
    <div className="fondo-modal">
      <div className="modal">
        <TriangleAlert size={36} className="texto-error" />
        <h3>{tipo === 'cancelado' ? 'Se canceló la transferencia' : 'Se interrumpió la transferencia'}</h3>
        <p className="modal__nombre">{nombre}</p>
        <p className="texto-suave">{mensaje}</p>
        <p className="texto-suave">{despues}</p>
        <div className="modal__botones">
          <button onClick={alCerrar}>Entendido</button>
        </div>
      </div>
    </div>
  )
}
