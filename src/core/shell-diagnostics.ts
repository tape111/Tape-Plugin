/** Stable PowerShell identifiers survive localized or incorrectly decoded stderr. */
export function shellDiagnostic(output: string) {
  if (/\bConversionSupportedOnlyToCoreTypes\b/i.test(output)) {
    return 'PowerShell 受限语言模式禁止此类型转换，请改用纯文本输出。';
  }
  if (/\b(?:CannotCreateTypeConstrainedLanguage|PropertySetterNotSupportedInConstrainedLanguage|MethodInvocationNotSupportedInConstrainedLanguage)\b/i.test(output)) {
    return 'PowerShell 受限语言模式限制了 .NET 操作，请改用内置命令。';
  }
}
