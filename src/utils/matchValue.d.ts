export type ValuePattern =
  | null
  | string
  | RegExp
  | ((value: unknown) => boolean)
  | ValuePattern[]
  | { [key: string]: ValuePattern };
