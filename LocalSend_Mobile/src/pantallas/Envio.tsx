import { useEffect, useRef, useState } from 'react'
import { ScrollView, View } from 'react-native'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { TriangleAlert } from 'lucide-react-native'
import { Text } from '@/components/ui/text'
import { Icon } from '@/components/ui/icon'
import { Button } from '@/components/ui/button'
import type { ProgresoTransferencia } from '../compartido/tipos'
import { useServicios } from '../contexto/ServiciosProvider'
import { useSeleccion } from '../hooks/useSeleccion'
import { enviarLote } from '../transferencia/enviarArchivo'
import { MiniaturaProgreso } from '../components/MiniaturaProgreso'

type Etapa = 'enviando' | 'terminado' | 'fallo'

export function Envio() {
  const router = useRouter()
  const { idDestino } = useLocalSearchParams<{ idDestino: string }>()
  const { ajustes, dispositivos, actualizarProgreso, cancelar } = useServicios()
  const { archivos } = useSeleccion()

  const [progresos, setProgresos] = useState<Record<string, ProgresoTransferencia>>({}) // por uri
  const [etapa, setEtapa] = useState<Etapa>('enviando')
  const [intento, setIntento] = useState(0)
  const terminados = useRef(new Set<string>()) // al reintentar, no reenviamos lo que ya llegó

  const destino = dispositivos.find((d) => d.id === idDestino)
  // Por qué se cortó la subida (Wi-Fi caído, el otro canceló, error de lectura…)
  const motivoCorte = Object.values(progresos).find((p) => p.estado === 'error' || p.estado === 'cancelado')?.mensajeError

  // Algún archivo del lote que todavía se esté enviando (o esperando que acepten)
  const enCurso = Object.values(progresos).find((p) => p.estado === 'enviando' || p.estado === 'esperando')

  useEffect(() => {
    if (!destino || !ajustes) {
      setEtapa('fallo')
      return
    }
    enviarPendientes()
  }, [intento])

  async function enviarPendientes(): Promise<void> {
    setEtapa('enviando')
    setProgresos((anteriores) =>
      // Al reintentar, limpiamos los errores viejos para no mostrar un motivo que ya no aplica
      Object.fromEntries(Object.entries(anteriores).filter(([uri]) => terminados.current.has(uri)))
    )
    const pendientes = archivos.filter((a) => !terminados.current.has(a.uri))

    // UN solo lote con todos los archivos: el receptor ve un único diálogo
    const completados = await enviarLote({
      archivos: pendientes,
      destino: destino!,
      remitente: { id: ajustes!.idDispositivo, alias: ajustes!.alias },
      alProgreso: (uri, progreso) => {
        setProgresos((anteriores) => ({ ...anteriores, [uri]: progreso }))
        actualizarProgreso(progreso)
      }
    })

    completados.forEach((uri) => terminados.current.add(uri))
    setEtapa(terminados.current.size === archivos.length ? 'terminado' : 'fallo')
  }

  // La selección NO se borra: así se puede volver a enviar a otro dispositivo.
  // Se quita con la X o con "Limpiar" en la pantalla Enviar.
  function terminar(): void {
    router.back()
  }

  return (
    <ScrollView className="flex-1 bg-background" contentContainerClassName="gap-4 p-5">
      <Text className="text-xl font-bold">Enviando a {destino?.alias ?? 'dispositivo desconectado'}</Text>

      {archivos.map((archivo) => (
        <MiniaturaProgreso key={archivo.uri} archivo={archivo} progreso={progresos[archivo.uri] ?? null} />
      ))}

      {etapa === 'enviando' && enCurso && (
        <Button variant="outline" onPress={() => cancelar(enCurso)}>
          <Text>Cancelar envío</Text>
        </Button>
      )}

      {etapa === 'fallo' && (
        <View className="gap-3">
          {motivoCorte && (
            <View className="flex-row items-start gap-3 rounded-2xl bg-card p-4">
              <Icon as={TriangleAlert} size={20} className="text-destructive" />
              <View className="flex-1 gap-1">
                <Text className="font-semibold">Se detuvo el envío</Text>
                <Text className="text-sm text-muted-foreground">{motivoCorte}</Text>
              </View>
            </View>
          )}
          <Text className="text-center text-muted-foreground">
            {destino
              ? 'Algunos archivos no llegaron. Tu selección sigue guardada, podés reintentar.'
              : 'El dispositivo ya no aparece en la red. Revisá que siga conectado al Wi-Fi.'}
          </Text>
          <Button disabled={!destino} onPress={() => setIntento((n) => n + 1)}>
            <Text>Reintentar</Text>
          </Button>
          <Button variant="outline" onPress={() => router.back()}>
            <Text>Volver</Text>
          </Button>
        </View>
      )}

      {etapa === 'terminado' && (
        <Button onPress={terminar}>
          <Text>Listo</Text>
        </Button>
      )}
    </ScrollView>
  )
}
