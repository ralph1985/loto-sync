import assert from 'node:assert/strict';
import test from 'node:test';
import {
  amountToCents,
  assertVerificationMatchesLine,
  calculateLinePrize,
  calculatePrimitivaLinePrize,
  isPersistablePrizeCents,
  normalizeApiResult,
  normalizeVerification,
  previousWeekDrawDates,
  resolveLineElMillionCode,
  scheduledDrawDate,
  sumLinePrizes,
  validateTicketLines,
  validateTicketLineNumbers
} from './weekly-prizes-lib.mjs';

test('calcula los sorteos de la semana anterior desde el domingo', () => {
  assert.deepEqual(previousWeekDrawDates(new Date('2026-08-23T08:00:00.000Z')), [
    { game: 'PRIMITIVA', date: '2026-08-17' },
    { game: 'PRIMITIVA', date: '2026-08-20' },
    { game: 'EUROMILLONES', date: '2026-08-21' },
    { game: 'PRIMITIVA', date: '2026-08-22' }
  ]);
});

test('resuelve el sorteo del dia anterior para el cron', () => {
  assert.deepEqual(scheduledDrawDate('PRIMITIVA', new Date('2026-08-25T12:00:00.000Z')), {
    game: 'PRIMITIVA',
    date: '2026-08-24'
  });
  assert.deepEqual(scheduledDrawDate('EUROMILLONES', new Date('2026-08-29T12:00:00.000Z')), {
    game: 'EUROMILLONES',
    date: '2026-08-28'
  });
  assert.throws(() => scheduledDrawDate('EUROMILLONES', new Date('2026-08-26T12:00:00.000Z')), /No hay sorteo/);
});

test('normaliza importes documentados en centimos', () => {
  assert.equal(amountToCents('12500000'), 12500000);
  assert.equal(amountToCents(250), 250);
  assert.equal(amountToCents(-1), null);
  assert.equal(amountToCents('9'.repeat(400)), null);
  assert.equal(amountToCents('9007199254740992'), null);
});

test('impide persistir premios fuera del rango Int del esquema', () => {
  assert.equal(isPersistablePrizeCents(2147483647), true);
  assert.equal(isPersistablePrizeCents(2147483648), false);
  assert.equal(isPersistablePrizeCents(100.5), false);
});

test('normaliza el resultado y su tabla de premios', () => {
  const payload = {
    data: {
      drawDate: '2026-08-22',
      combination: [1, 2, 3, 4, 5, 6],
      resultData: { complementario: 7, reintegro: 8 },
      prizes: [
        { categoryName: 'Especial (6 Aciertos + R)', prizeAmount: '0' },
        { categoryName: '1ª (6 Aciertos)', prizeAmount: '100' },
        { categoryName: '2ª (5 Aciertos + C)', prizeAmount: '100' },
        { categoryName: '3ª (5 Aciertos)', prizeAmount: '100' },
        { categoryName: '4ª (4 Aciertos)', prizeAmount: '100' },
        { categoryName: '5ª (3 Aciertos)', prizeAmount: '100' },
        { categoryName: 'Reintegro', prizeAmount: '100' }
      ]
    }
  };
  const result = normalizeApiResult(payload, 'PRIMITIVA', '2026-08-22');
  assert.deepEqual(result.numbers, [1, 2, 3, 4, 5, 6]);
  assert.equal(result.reintegro, 8);
  assert.equal(calculateLinePrize({ verification: { prizeCents: null }, result, game: 'PRIMITIVA', line: { reintegro: 8 } }), 100);
  assert.throws(() => normalizeApiResult({
    data: {
      ...payload.data,
      prizes: payload.data.prizes.map((prize, index) => index === 0
        ? { ...prize, categoryName: 'Especial (5 Aciertos + R)' }
        : prize)
    }
  }, 'PRIMITIVA', '2026-08-22'), /escrutinio.*incompleto/i);
  assert.throws(() => normalizeApiResult({
    data: {
      ...payload.data,
      resultData: { ...payload.data.resultData, complementario: 1 }
    }
  }, 'PRIMITIVA', '2026-08-22'), /complementario.*coincide/i);
  assert.throws(() => normalizeApiResult({
    data: { ...payload.data, combination: [true, 2, 3, 4, 5, 6] }
  }, 'PRIMITIVA', '2026-08-22'), /combinación.*no válida/i);
  assert.throws(() => normalizeApiResult({
    data: {
      ...payload.data,
      prizes: payload.data.prizes
        .filter((prize) => !/^reintegro/i.test(prize.categoryName))
        .map((prize, index) => index === 0
          ? { ...prize, categoryName: 'Especial (6 + Reint.)' }
          : prize)
    }
  }, 'PRIMITIVA', '2026-08-22'), /escrutinio.*incompleto/i);
});

test('rechaza resultados primarios incompletos antes de aceptar el cálculo', () => {
  const primitiva = {
    data: {
      drawDate: '2026-12-05',
      combination: [1, 2, 3, 4, 5, 6],
      resultData: { complementario: 7, reintegro: 8 }
    }
  };
  assert.throws(() => normalizeApiResult({ data: { ...primitiva.data, combination: [1, 2, 3, 4, 5] } }, 'PRIMITIVA', '2026-12-05'), /combinación.*no válida/i);
  assert.throws(() => normalizeApiResult({ data: { ...primitiva.data, combination: [1, 2, 3, 4, 5, 50] } }, 'PRIMITIVA', '2026-12-05'), /combinación.*no válida/i);
  assert.throws(() => normalizeApiResult({ data: { ...primitiva.data, resultData: { complementario: null, reintegro: 8 } } }, 'PRIMITIVA', '2026-12-05'), /complementario.*reintegro/i);
  assert.throws(() => normalizeApiResult(primitiva, 'PRIMITIVA', '2026-12-05'), /escrutinio.*incompleto/i);
  assert.throws(() => normalizeApiResult({
    data: {
      drawDate: '2026-12-04',
      combination: [1, 2, 3, 4],
      resultData: { estrellas: [1], elMillionCode: 'ABC12345' }
    }
  }, 'EUROMILLONES', '2026-12-04'), /combinación.*no válida/i);
  assert.throws(() => normalizeApiResult({
    data: {
      drawDate: '2026-12-04',
      combination: [1, 2, 3, 4, 5],
      resultData: { estrellas: [1, 2] }
    }
  }, 'EUROMILLONES', '2026-12-04'), /estrellas.*código/i);
  const euromillonesPayload = {
    data: {
      drawDate: '2026-12-04',
      combination: [1, 2, 3, 4, 5],
      resultData: { estrellas: [1, 2], elMillionCode: 'ABC12345' },
      prizes: [
        { categoryName: '1ª 5 + 2', prizeAmount: '100' },
        { categoryName: '2ª 5 + 1', prizeAmount: '100' },
        { categoryName: '3ª 5 + 0', prizeAmount: '100' },
        { categoryName: '4ª 4 + 2', prizeAmount: '100' },
        { categoryName: '5ª 4 + 1', prizeAmount: '100' },
        { categoryName: '6ª 3 + 2', prizeAmount: '100' },
        { categoryName: '7ª 4 + 0', prizeAmount: '100' },
        { categoryName: '8ª 2 + 2', prizeAmount: '100' },
        { categoryName: '9ª 3 + 1', prizeAmount: '100' },
        { categoryName: '10ª 3 + 0', prizeAmount: '100' },
        { categoryName: '11ª 1 + 2', prizeAmount: '100' },
        { categoryName: '12ª 2 + 1', prizeAmount: '100' },
        { categoryName: '13ª 2 + 0', prizeAmount: '100' }
      ]
    }
  };
  assert.deepEqual(normalizeApiResult(euromillonesPayload, 'EUROMILLONES', '2026-12-04').stars, [1, 2]);
  assert.throws(() => normalizeApiResult({
    data: {
      ...euromillonesPayload.data,
      resultData: { ...euromillonesPayload.data.resultData, estrellas: [true, 2] }
    }
  }, 'EUROMILLONES', '2026-12-04'), /estrellas.*código/i);
});

test('rechaza verificaciones de línea incompletas para activar el fallback', () => {
  assert.throws(() => normalizeVerification({ data: { isWinner: false } }), /verificación.*incompleta/i);
  assert.throws(() => normalizeVerification({
    data: {
      isWinner: false,
      mainNumbersMatched: 1,
      extraNumbersMatched: 0,
      matchedNumbers: [true],
      matchedExtraNumbers: []
    }
  }), /verificación.*incompleta/i);
  assert.throws(() => normalizeVerification({
    data: {
      isWinner: false,
      mainNumbersMatched: 6,
      extraNumbersMatched: 0,
      matchedNumbers: [1, 2, 3, 4, 5, 6],
      matchedExtraNumbers: []
    }
  }), /verificación.*incompleta/i);
  assert.throws(() => normalizeVerification({
    data: {
      isWinner: true,
      mainNumbersMatched: 0,
      extraNumbersMatched: 0,
      matchedNumbers: [],
      matchedExtraNumbers: []
    }
  }), /premio.*incompleta/i);
  assert.throws(() => normalizeVerification({
    data: {
      isWinner: false,
      mainNumbersMatched: 5,
      extraNumbersMatched: 2,
      matchedNumbers: [1, 2, 3, 4, 5],
      matchedExtraNumbers: [7, 8],
      prize: { prizeAmount: '0' }
    }
  }), /incoherente con los aciertos/i);
  assert.deepEqual(normalizeVerification({
    data: {
      isWinner: true,
      mainNumbersMatched: 2,
      extraNumbersMatched: 1,
      matchedNumbers: [10, 20],
      matchedExtraNumbers: [7],
      prize: { prizeAmount: '500', categoryName: '12ª categoría' }
    }
  }).matchedExtraNumbers, [7]);
});

test('rechaza una verificación primaria que no coincide con los aciertos reales de la línea', () => {
  const verification = normalizeVerification({
    data: {
      isWinner: true,
      mainNumbersMatched: 2,
      extraNumbersMatched: 1,
      matchedNumbers: [10, 20],
      matchedExtraNumbers: [7],
      prize: { prizeAmount: '500' }
    }
  });
  assert.throws(() => assertVerificationMatchesLine({
    verification,
    numbers: [10, 21, 33, 40, 45],
    stars: [7, 9],
    result: { numbers: [10, 21, 33, 40, 45], stars: [7, 11] },
    expectedPrizeCents: 500
  }), /no coincide con los aciertos reales/i);
});

test('rechaza boletos sin líneas o con combinaciones almacenadas incompletas', () => {
  assert.throws(() => validateTicketLines('PRIMITIVA', []), /boleto.*no contiene líneas/i);
  assert.throws(() => validateTicketLineNumbers('PRIMITIVA', []), /línea.*PRIMITIVA.*no es válida/i);
  assert.throws(() => validateTicketLineNumbers('EUROMILLONES', [
    ...[1, 2, 3, 4, 5].map((value) => ({ kind: 'MAIN', value }))
  ]), /línea.*EUROMILLONES.*no es válida/i);
  assert.throws(() => validateTicketLineNumbers('PRIMITIVA', [
    ...[1, 2, 3, 4, 5, 5].map((value) => ({ kind: 'MAIN', value }))
  ]), /línea.*PRIMITIVA.*no es válida/i);
  const validEuroLine = [
    ...[1, 2, 3, 4, 5].map((value) => ({ kind: 'MAIN', value })),
    ...[6, 7].map((value) => ({ kind: 'STAR', value }))
  ];
  assert.deepEqual(validateTicketLineNumbers('EUROMILLONES', validEuroLine), {
    numbers: [1, 2, 3, 4, 5],
    stars: [6, 7]
  });
});

test('rechaza complementario y reintegro de Primitiva fuera de rango o repetidos', () => {
  const numbers = [1, 2, 3, 4, 5, 6].map((value) => ({ kind: 'MAIN', value }));
  assert.throws(() => validateTicketLines('PRIMITIVA', [{
    numbers,
    complement: 50,
    reintegro: 0
  }]), /complementario.*no es válido/i);
  assert.throws(() => validateTicketLines('PRIMITIVA', [{
    numbers,
    complement: 1,
    reintegro: 0
  }]), /complementario.*no es válido/i);
  assert.throws(() => validateTicketLines('PRIMITIVA', [{
    numbers,
    complement: 7,
    reintegro: 10
  }]), /reintegro.*no es válido/i);
  assert.deepEqual(validateTicketLines('PRIMITIVA', [{
    numbers,
    complement: 7,
    reintegro: 0
  }]), [{ numbers: [1, 2, 3, 4, 5, 6], stars: [] }]);
});

test('conserva el código El Millón legado y rechaza códigos no válidos', () => {
  const legacyTicket = { lineCode: null, ticketCode: 'abc12345', lineCodes: [] };
  assert.equal(resolveLineElMillionCode({ ...legacyTicket, linePosition: 0 }), 'ABC12345');
  assert.equal(resolveLineElMillionCode({ ...legacyTicket, linePosition: 1 }), null);
  assert.equal(resolveLineElMillionCode({ ...legacyTicket, lineCodes: ['   ', 'DEF12345'], linePosition: 0 }), null);
  assert.equal(resolveLineElMillionCode({ ...legacyTicket, lineCodes: ['   '], linePosition: 0 }), 'ABC12345');
  assert.equal(resolveLineElMillionCode({ lineCode: null, ticketCode: null, lineCodes: [], linePosition: 0 }), null);
  assert.throws(() => resolveLineElMillionCode({
    lineCode: 'bad-code',
    ticketCode: 'ABC12345',
    lineCodes: ['bad-code'],
    linePosition: 0
  }), /código de El Millón no es válido/i);
});

test('suma los premios de todas las lineas', () => {
  assert.equal(sumLinePrizes([{ prizeCents: 100 }, { prizeCents: 250 }]), 350);
});

test('calcula 3 aciertos mas reintegro con la tabla de Primitiva', () => {
  const result = {
    numbers: [1, 2, 3, 4, 5, 6],
    complementario: 7,
    reintegro: 3,
    prizes: [
      { categoryName: '5ª (3)', prizeAmount: '800' },
      { categoryName: 'Reint.', prizeAmount: '100' }
    ]
  };
  const calculated = calculatePrimitivaLinePrize({
    result,
    numbers: [1, 2, 3, 7, 10, 11],
    line: { complement: 7, reintegro: 3 }
  });
  assert.deepEqual(calculated, {
    prizeCents: 900,
    category: '3 aciertos + reintegro',
    matchesMain: 3,
    complementMatch: true,
    reintegroMatch: true
  });
});

test('no confunde el premio especial con el reintegro ordinario', () => {
  const result = {
    numbers: [1, 2, 3, 4, 5, 6],
    complementario: 7,
    reintegro: 3,
    prizes: [
      { categoryName: 'Especial (6 + Reint.)', prizeAmount: '900000000' },
      { categoryName: '1ª (6)', prizeAmount: '312854173' },
      { categoryName: '2ª (5+C)', prizeAmount: '1200' },
      { categoryName: '3ª (5)', prizeAmount: '500' },
      { categoryName: '4ª (4)', prizeAmount: '80' },
      { categoryName: '5ª (3)', prizeAmount: '8' },
      { categoryName: 'Reintegro', prizeAmount: '100' }
    ]
  };
  assert.equal(calculatePrimitivaLinePrize({
    result,
    numbers: [10, 11, 12, 13, 14, 15],
    line: { complement: null, reintegro: 3 }
  }).prizeCents, 100);
});

test('calculateLinePrize no usa la categoría especial como reintegro ordinario', () => {
  const result = {
    reintegro: 5,
    prizes: [
      { categoryName: 'Especial (6 + Reint.)', prizeAmount: '900000000' },
      { categoryName: 'Reintegro', prizeAmount: '100' }
    ]
  };
  const verification = { isWinner: false, prizeCents: null };
  assert.equal(calculateLinePrize({ verification, result, game: 'PRIMITIVA', line: { reintegro: 5 } }), 100);
  assert.equal(calculateLinePrize({
    verification,
    result: { ...result, prizes: result.prizes.slice(0, 1) },
    game: 'PRIMITIVA',
    line: { reintegro: 5 }
  }), null);
});

test('detecta 5 aciertos con complementario solo entre los seis números jugados', () => {
  const result = {
    numbers: [1, 2, 3, 4, 5, 6],
    complementario: 7,
    reintegro: 8,
    prizes: [
      { categoryName: '2ª (5+C)', prizeAmount: '1200' },
      { categoryName: '3ª (5)', prizeAmount: '500' }
    ]
  };
  const withComplement = calculatePrimitivaLinePrize({
    result,
    numbers: [1, 2, 3, 4, 5, 7],
    line: { complement: null, reintegro: null }
  });
  const withoutComplement = calculatePrimitivaLinePrize({
    result,
    numbers: [1, 2, 3, 4, 5, 8],
    line: { complement: 7, reintegro: null }
  });
  assert.equal(withComplement.prizeCents, 1200);
  assert.equal(withoutComplement.prizeCents, 500);
});

test('usa la categoría especial cuando coinciden seis números y el reintegro', () => {
  const result = {
    numbers: [1, 2, 3, 4, 5, 6],
    complementario: 7,
    reintegro: 8,
    prizes: [
      { categoryName: 'Especial (6 + Reint.)', prizeAmount: '900000000' },
      { categoryName: '1ª (6)', prizeAmount: '312854173' },
      { categoryName: 'Reintegro', prizeAmount: '100' }
    ]
  };
  const calculated = calculatePrimitivaLinePrize({
    result,
    numbers: [1, 2, 3, 4, 5, 6],
    line: { complement: 7, reintegro: 8 }
  });
  assert.deepEqual(calculated, {
    prizeCents: 1212854173,
    category: '6 aciertos + reintegro',
    matchesMain: 6,
    complementMatch: false,
    reintegroMatch: true
  });
});

test('interpreta las categorías abreviadas publicadas por SELAE para Primitiva', () => {
  const result = {
    numbers: [1, 2, 3, 4, 5, 6],
    complementario: 7,
    reintegro: 8,
    prizes: [
      { categoryName: '2ª (5 + Compl.)', prizeAmount: '1200' },
      { categoryName: '3ª (5)', prizeAmount: '500' },
      { categoryName: '4ª (4)', prizeAmount: '80' },
      { categoryName: '5ª (3)', prizeAmount: '8' },
      { categoryName: 'Reint.', prizeAmount: '100' }
    ]
  };
  const calculate = (numbers) => calculatePrimitivaLinePrize({
    result,
    numbers,
    line: { complement: 7, reintegro: null }
  });

  assert.equal(calculate([1, 2, 3, 4, 5, 7]).prizeCents, 1200);
  assert.equal(calculate([1, 2, 3, 4, 5, 9]).prizeCents, 500);
  assert.equal(calculate([1, 2, 3, 4, 10, 11]).prizeCents, 80);
  const resultWithShortComplementCategory = {
    ...result,
    prizes: result.prizes.map((prize, index) => index === 0
      ? { ...prize, categoryName: '2ª (5+C)' }
      : prize)
  };
  assert.equal(calculatePrimitivaLinePrize({
    result: resultWithShortComplementCategory,
    numbers: [1, 2, 3, 4, 5, 7],
    line: { complement: 7, reintegro: null }
  }).prizeCents, 1200);
});
