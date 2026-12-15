const ARIL_PATH =
  "M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z";

export function BrandMark({ className = "size-5" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 512 512"
      aria-hidden="true"
    >
      <circle cx="256" cy="256" r="234" fill="var(--token-accent)" />
      <g fill="var(--token-canvas)">
        <path d={ARIL_PATH} />
        <path d={ARIL_PATH} transform="rotate(60 256 256)" />
        <path d={ARIL_PATH} transform="rotate(120 256 256)" />
        <path d={ARIL_PATH} transform="rotate(180 256 256)" />
        <path d={ARIL_PATH} transform="rotate(240 256 256)" />
        <path d={ARIL_PATH} transform="rotate(300 256 256)" />
      </g>
    </svg>
  );
}
