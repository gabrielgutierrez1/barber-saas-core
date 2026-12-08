/** Hop counts require a fixed, enforced proxy topology; see docs/deployment.md. */
export function trustProxyHops(value: string | undefined): number {
  if (value === undefined) return 0;
  // Deliberately bounded: never coerce booleans, fractions, Infinity or empty strings.
  if (!/^(0|[1-9]|10)$(?![\s\S])/.test(value))
    throw new Error('TRUST_PROXY_HOPS debe ser un entero entre 0 y 10; verifica la topología del proxy');
  return Number(value);
}
