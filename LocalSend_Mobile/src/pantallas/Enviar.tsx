import { ActivityIndicator, Alert, Pressable, ScrollView, View } from 'react-native'
import { useRouter } from 'expo-router'
import { FilePlus, Images } from 'lucide-react-native'
import { useColorScheme } from 'nativewind'
import { Text } from '@/components/ui/text'
import { Icon } from '@/components/ui/icon'
import { color } from '../compartido/tema'
import type { Dispositivo } from '../compartido/tipos'
import { useServicios } from '../contexto/ServiciosProvider'
import { useSeleccion } from '../hooks/useSeleccion'
import { VistaArchivo } from '../components/VistaArchivo'
import { TarjetaDispositivo } from '../components/TarjetaDispositivo'
import { AvisoWifi } from '../components/AvisoWifi'
import { AgregarPorIp } from '../components/AgregarPorIp'
import { FilaProgreso } from '../components/FilaProgreso'
import { formatearBytes } from '../utils/formato'
import { vibrarToque } from '../utils/vibracion'

// Regla de los 3 toques: 1) elegir archivo  2) tocar dispositivo  3) confirmar
export function Enviar() {
  const router = useRouter()
  const { enWifi, dispositivos, envios, limpiarEnvios } = useServicios()
  const { archivos, elegirDocumentos, elegirDeGaleria, quitar, limpiar } = useSeleccion()
  const total = archivos.reduce((suma, a) => suma + a.tamano, 0)
  const { colorScheme } = useColorScheme()

  function confirmarEnvio(dispositivo: Dispositivo): void {
    vibrarToque()
    const cantidad = archivos.length === 1 ? archivos[0].nombre : `${archivos.length} archivos`

    Alert.alert('¿Enviar?', `${cantidad} a ${dispositivo.alias}`, [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Enviar', onPress: () => router.push({ pathname: '/envio', params: { idDestino: dispositivo.id } }) }
    ])
  }

  return (
    <ScrollView contentContainerClassName="gap-4 p-4">
      <View className="gap-3 rounded-xl border border-border bg-card p-4">
        <Text className="text-base font-semibold">Archivos</Text>

        <Pressable
          onPress={elegirDocumentos}
          className="flex-row items-center justify-center gap-2 rounded-xl bg-primary py-4 active:opacity-90"
        >
          <Icon as={FilePlus} size={20} className="text-primary-foreground" />
          <Text className="text-base font-medium text-primary-foreground">Elegir archivos</Text>
        </Pressable>

        <Pressable
          onPress={elegirDeGaleria}
          className="flex-row items-center justify-center gap-2 rounded-xl border border-border bg-background py-3 active:bg-muted"
        >
          <Icon as={Images} size={18} className="text-foreground" />
          <Text className="text-sm font-medium">Fotos y videos</Text>
        </Pressable>

        {archivos.length > 0 && (
          <View className="gap-2 pt-1">
            <View className="flex-row items-center justify-between">
              <Text className="text-sm text-muted-foreground">
                {archivos.length} {archivos.length === 1 ? 'archivo' : 'archivos'} ({formatearBytes(total)})
              </Text>
              <Pressable onPress={limpiar} hitSlop={8}>
                <Text className="text-sm font-medium text-primary">Limpiar</Text>
              </Pressable>
            </View>
            {archivos.map((archivo) => <VistaArchivo key={archivo.uri} archivo={archivo} alQuitar={quitar} />)}
          </View>
        )}
      </View>

      <View className="gap-3 rounded-xl border border-border bg-card p-4">
        <View className="flex-row items-center gap-2">
          <Text className="text-base font-semibold">Dispositivos cercanos</Text>
          {enWifi && <ActivityIndicator size="small" color={color('primary', colorScheme === 'dark')} />}
        </View>

        {!enWifi && <AvisoWifi />}
        {enWifi && dispositivos.length === 0 && (
          <Text className="py-4 text-center text-muted-foreground">Buscando dispositivos en la red…</Text>
        )}
        {dispositivos.map((d) => (
          <TarjetaDispositivo key={d.id} dispositivo={d} habilitado={archivos.length > 0} alTocar={confirmarEnvio} />
        ))}
        {dispositivos.length > 0 && archivos.length === 0 && (
          <Text className="text-center text-sm text-muted-foreground">Elegí al menos un archivo para poder enviar.</Text>
        )}

        {enWifi && <AgregarPorIp />}
      </View>

      {/* Lo que mandaste queda acá aunque cambies de pantalla (lo recibido está en "Recibir") */}
      {envios.length > 0 && (
        <View className="gap-3 rounded-xl border border-border bg-card p-4">
          <View className="flex-row items-center justify-between">
            <Text className="text-base font-semibold">Enviados</Text>
            <Pressable onPress={limpiarEnvios} hitSlop={8}>
              <Text className="text-sm font-medium text-primary">Limpiar terminadas</Text>
            </Pressable>
          </View>
          {envios.map((p) => <FilaProgreso key={p.idTransferencia} progreso={p} />)}
        </View>
      )}
    </ScrollView>
  )
}