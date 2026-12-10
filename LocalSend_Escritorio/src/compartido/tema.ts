// Paleta de colores de LocalSend: minimalista, neutra, con un solo acento azul.
// Debe ser IDÉNTICO en escritorio y móvil: es la ÚNICA fuente de colores.
//
// Los valores están en HSL sin "hsl()" ("221 83% 53%") porque así los usan
// tanto Tailwind/NativeWind (móvil) como el CSS (escritorio): hsl(var(--primary)).

export type ModoTema = 'sistema' | 'claro' | 'oscuro'

const claro = {
  background: '0 0% 100%', // blanco
  foreground: '221 39% 11%', // #111827
  card: '220 14% 97%', // gris muy suave para paneles
  'card-foreground': '221 39% 11%',
  popover: '0 0% 100%',
  'popover-foreground': '221 39% 11%',
  primary: '221 83% 53%', // azul #2563EB
  'primary-foreground': '0 0% 100%',
  secondary: '214 100% 97%', // azul muy claro (selección)
  'secondary-foreground': '224 76% 40%',
  muted: '220 14% 94%',
  'muted-foreground': '220 9% 46%', // #6B7280
  accent: '214 100% 97%',
  'accent-foreground': '224 76% 40%',
  destructive: '0 72% 51%',
  'destructive-foreground': '0 0% 100%',
  success: '142 71% 36%', // verde, solo para "listo para recibir"
  border: '220 13% 91%', // #E5E7EB
  input: '220 13% 91%',
  ring: '221 83% 53%'
}

type Paleta = typeof claro

const oscuro: Paleta = {
  background: '222 24% 9%',
  foreground: '220 14% 93%',
  card: '222 20% 13%',
  'card-foreground': '220 14% 93%',
  popover: '222 20% 13%',
  'popover-foreground': '220 14% 93%',
  primary: '217 91% 60%',
  'primary-foreground': '222 47% 11%',
  secondary: '222 35% 20%',
  'secondary-foreground': '214 90% 85%',
  muted: '222 18% 17%',
  'muted-foreground': '220 9% 65%',
  accent: '222 35% 20%',
  'accent-foreground': '214 90% 85%',
  destructive: '0 70% 62%',
  'destructive-foreground': '0 0% 100%',
  success: '142 60% 50%',
  border: '222 15% 22%',
  input: '222 15% 22%',
  ring: '217 91% 60%'
}

export const PALETAS = { claro, oscuro }

// { '--primary': '221 83% 53%', ... } listo para usar como variables CSS
export function variablesCss(esOscuro: boolean): Record<string, string> {
  const paleta = esOscuro ? oscuro : claro
  return Object.fromEntries(Object.entries(paleta).map(([nombre, valor]) => [`--${nombre}`, valor]))
}

// Color listo para usar donde no llegan las clases (ej: color de un ícono nativo)
export function color(nombre: keyof Paleta, esOscuro: boolean): string {
  return `hsl(${(esOscuro ? oscuro : claro)[nombre].replace(/ /g, ', ')})`
}