/**
 * A comic meter: a skewed bar whose fill is written through the CSSOM.
 *
 * The edge's Content-Security-Policy has no `style-src 'unsafe-inline'`, so a `style`
 * attribute would be refused. Writing a custom property with `element.style.setProperty`
 * is a CSSOM mutation, which the policy allows, so a value that changes every frame stays
 * a class plus one variable rather than an inline attribute.
 */

import { useEffect, useRef } from 'react';
import styles from './Meter.module.css';

export interface MeterProps {
  readonly label: string;
  readonly value: number;
  readonly max: number;
  /** Extra class for the fill, e.g. a colour variant. */
  readonly tone?: 'hp' | 'energy' | 'rage' | 'heat' | 'shield';
  readonly testId?: string;
  /** Rendered next to the label, e.g. `120 / 1450`. */
  readonly text?: string;
}

export function Meter({ label, value, max, tone = 'hp', testId, text }: MeterProps) {
  const fillRef = useRef<HTMLDivElement | null>(null);
  const share = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;

  useEffect(() => {
    fillRef.current?.style.setProperty('--fill', share.toFixed(4));
  }, [share]);

  return (
    <div className={styles.meter} data-testid={testId}>
      <div className={styles.head}>
        <span className={styles.label}>{label}</span>
        {text !== undefined && <span className={styles.text}>{text}</span>}
      </div>
      <div
        className={styles.track}
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Math.round(value)}
      >
        <div ref={fillRef} className={`${styles.fill} ${styles[tone]}`} />
      </div>
    </div>
  );
}
