// Prescribe die faces without changing the production source of randomness.
export function mockDice(sides: number, ...faces: number[]) {
  let index = 0;
  const next = () => faces[index++ % faces.length] - 1;
  if (typeof crypto === 'undefined') {
    return jest.spyOn(Math, 'random').mockImplementation(() => next() / sides);
  }
  return jest.spyOn(crypto, 'getRandomValues').mockImplementation(buffer => {
    if (buffer instanceof Uint32Array) buffer[0] = next();
    return buffer;
  });
}
