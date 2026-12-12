interface TapeLogoProps {
  size?: number;
  className?: string;
  title?: string;
}

export function TapeLogo({ size = 24, className, title }: TapeLogoProps) {
  return (
    <svg className={className ? `tape-logo ${className}` : 'tape-logo'}
      width={size} height={size} viewBox="0 0 64 64" fill="currentColor"
      role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true}
      focusable="false">
      <path d="M11.5 10H59.5L54 21H39.6L28.2 43.8C27.5 45.2 28.2 46.2 29.9 46.2H40.9L36 56H23.7C15.5 56 12.3 51.6 15.8 44.6L27.6 21H6Z" />
    </svg>
  );
}
