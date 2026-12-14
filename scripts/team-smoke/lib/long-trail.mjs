/**
 * Synthetic 25k-fix mission. A walker makes six switchbacks between two
 * long noisy stops. Deliberately keep both stops away from the test bends.
 */
export function longTrail() {
  let state = 23
  const jitter = () => (state = state * 16807 % 2147483647) / 2147483647 - 0.5
  return Array.from({ length: 25_000 }, (_, i) => {
    const step = i - 12_000
    const walking = step >= 0 && step <= 960
    return {
      walking,
      lat: 52 + (walking ? step / 100_000 : (step < 0 ? 0 : 0.0096) + jitter() * 0.004),
      lon: -9.75 + (walking ? (80 - Math.abs(80 - step % 160)) / 10_000 : jitter() * 0.006),
    }
  })
}
