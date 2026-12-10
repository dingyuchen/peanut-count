// Vite is nested under the test runner. Only the fixture imports use these APIs.
declare module '*.eml?raw' {
  const source: string
  export default source
}
interface ImportMeta {
  glob<T>(pattern: string, options: { eager: true; query?: string; import?: 'default' }): Record<string, T>
}
