import AsyncStorage from '@react-native-async-storage/async-storage'
import { File } from 'expo-file-system'

// En el celular el archivo se escribe con su nombre final. Si la app se cierra de golpe
// a mitad de una recepción quedaría incompleto, así que anotamos cuáles están a medias
// y los borramos la próxima vez que se abre la app.
const CLAVE = 'localsend:parciales'

// Una sola cola, para que dos cambios a la lista no se pisen
let cola: Promise<void> = Promise.resolve()

function cambiarLista(cambio: (uris: string[]) => string[]): Promise<void> {
  cola = cola
    .then(async () => {
      const uris: string[] = JSON.parse((await AsyncStorage.getItem(CLAVE)) ?? '[]')
      await AsyncStorage.setItem(CLAVE, JSON.stringify(cambio(uris)))
    })
    .catch((error) => console.warn('[Parciales]', error))
  return cola
}

export const anotarParcial = (uri: string): Promise<void> => cambiarLista((uris) => [...uris, uri])
export const olvidarParcial = (uri: string): Promise<void> => cambiarLista((uris) => uris.filter((u) => u !== uri))

let yaSeLimpio = false

// Se llama una sola vez, al abrir la app
export function limpiarParciales(): void {
  if (yaSeLimpio) return
  yaSeLimpio = true
  void cambiarLista((uris) =>
    uris.filter((uri) => {
      try {
        const archivo = new File(uri)
        if (archivo.exists) archivo.delete()
        return false
      } catch {
        return true // no se pudo borrar: lo intentamos la próxima
      }
    })
  )
}
