import React from "react";

interface IconProps {
  size?: number;
}

export const CopyIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5.5" y="5.5" width="8" height="8.5" rx="1.5" />
    <path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2" />
  </svg>
);

export const CheckIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="#059669" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 8.5l3.2 3.2L13 4.5" />
  </svg>
);

export const GoogleIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z" />
    <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3a7.17 7.17 0 0 1-10.67-3.77H1.4v3.09A12 12 0 0 0 12 24z" />
    <path fill="#FBBC05" d="M5.39 14.32a7.2 7.2 0 0 1 0-4.64V6.59H1.4a12 12 0 0 0 0 10.82l3.99-3.09z" />
    <path fill="#EA4335" d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.4 6.59l3.99 3.09A7.16 7.16 0 0 1 12 4.75z" />
  </svg>
);

// Institutional library discovery icon mark (rounded square with stacked chevrons)
export const DiscoverEdIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="2" width="20" height="20" rx="3.2" />
    <path d="M2 12.2 L12 6.2 L22 12.2" />
    <path d="M2 15.2 L12 9.2 L22 15.2" />
    <path d="M2 18.2 L12 12.2 L22 18.2" />
    <path d="M2 21.0 L12 15.2 L22 21.0" />
  </svg>
);

export const DoiIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6.8 9.2a3.2 3.2 0 0 0 4.5 0l1.9-1.9a3.2 3.2 0 0 0-4.5-4.5L7.6 3.9" />
    <path d="M9.2 6.8a3.2 3.2 0 0 0-4.5 0L2.8 8.7a3.2 3.2 0 1 0 4.5 4.5l1.1-1.1" />
  </svg>
);

export const RefreshIcon: React.FC<IconProps & { spinning?: boolean }> = ({ size = 13, spinning = false }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className={spinning ? "spin-icon" : undefined}
  >
    <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65" />
    <path d="M13.5 2.5v2.6h-2.6" />
  </svg>
);

export const PlusIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <path d="M8 3v10M3 8h10" />
  </svg>
);

/** A closed book: marks a book or a chapter in one. */
export const BookIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 2.5h8.5a1 1 0 0 1 1 1v10H4.2A1.2 1.2 0 0 1 3 12.3V2.5z" />
    <path d="M3 12.3a1.2 1.2 0 0 1 1.2-1.2h8.3" />
    <path d="M5.5 5h4.5" />
  </svg>
);

/** An award rosette: a rosette with two ribbon tails. `fill` is the rosette's colour. */
export const RosetteIcon: React.FC<IconProps & { fill?: string }> = ({ size = 14, fill = "#d4a017" }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.2 9.6 3.6 15l2.3-1.1L7.3 16l1-5.4z" fill={fill} opacity="0.85" />
    <path d="M10.8 9.6 12.4 15l-2.3-1.1L8.7 16l-1-5.4z" fill={fill} opacity="0.85" />
    <circle cx="8" cy="6" r="5.2" fill={fill} />
    <circle cx="8" cy="6" r="3.3" fill="none" stroke="#fff" strokeWidth="1" opacity="0.9" />
  </svg>
);
