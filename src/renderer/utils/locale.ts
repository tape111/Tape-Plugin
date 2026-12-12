// The standalone Tape panel currently ships the same Simplified Chinese copy as the desktop defaults.
export const useLocale = () => ({locale: 'zh-CN' as const});
export const useUiCopy = () => (message:string,...args:(string|number)[]) =>
  message.replace(/\{(\d+)\}/g, (_,n)=>String(args[Number(n)]??''));
