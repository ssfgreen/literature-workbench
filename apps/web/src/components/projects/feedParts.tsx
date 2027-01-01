import React from "react";

/** The line icons of the Feed view's buttons. */
export const Svg: React.FC<{ children: React.ReactNode; size?: number; fill?: string }> = ({ children, size = 20, fill = "none" }) => (
  <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill={fill} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);
