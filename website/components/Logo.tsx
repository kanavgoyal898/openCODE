import { useId } from 'react';

/** The openCODE mark: an eye drawn from code brackets, ‹•›. Same artwork as docs/assets/logo.svg. */
export function Logo({
  size = 32,
  title = 'openCODE',
  decorative = false,
}: {
  size?: number;
  title?: string;
  /** Hide from assistive tech when visible text next to it already names the product. */
  decorative?: boolean;
}) {
  const id = useId();
  const bg = `${id}-bg`;
  const ink = `${id}-ink`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 128 128"
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': title })}
    >
      <defs>
        <linearGradient id={bg} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#151B2E" />
          <stop offset="1" stopColor="#0A0E1A" />
        </linearGradient>
        <linearGradient id={ink} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5EEAD4" />
          <stop offset="1" stopColor="#818CF8" />
        </linearGradient>
      </defs>
      <rect width="128" height="128" rx="28" fill={`url(#${bg})`} />
      <rect
        x="1"
        y="1"
        width="126"
        height="126"
        rx="27"
        fill="none"
        stroke="#fff"
        strokeOpacity="0.08"
        strokeWidth="2"
      />
      <g fill="none" stroke={`url(#${ink})`} strokeWidth="10" strokeLinecap="round" strokeLinejoin="round">
        <path d="M44 38 L20 64 L44 90" />
        <path d="M84 38 L108 64 L84 90" />
      </g>
      <circle cx="64" cy="64" r="17" fill="none" stroke={`url(#${ink})`} strokeWidth="7" />
      <circle cx="64" cy="64" r="7" fill="#E0F2FE" />
    </svg>
  );
}
