/** Error de configuración con mensaje legible en español. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}
