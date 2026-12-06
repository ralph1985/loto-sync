import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOfficialResultsUrl,
  calculateEuromillonesLinePrize,
  fetchOfficialResult,
  fetchResultWithFallback,
  parseOfficialResultPayload
} from './official-results.mjs';

test('construye la URL oficial SELAE con juego y fecha exactos', () => {
  assert.equal(
    buildOfficialResultsUrl('PRIMITIVA', '2026-12-05'),
    'https://www.loteriasyapuestas.es/servicios/fechav3?game_id=LAPR&fecha_sorteo=20261205'
  );
  assert.equal(
    buildOfficialResultsUrl('EUROMILLONES', '2026-12-04'),
    'https://www.loteriasyapuestas.es/servicios/fechav3?game_id=EMIL&fecha_sorteo=20261204'
  );
  assert.throws(() => buildOfficialResultsUrl('BONOLOTO', '2026-12-05'), /juego no admitido/i);
  assert.throws(() => buildOfficialResultsUrl('PRIMITIVA', '2026-02-31'), /fecha no válida/i);
});

test('normaliza el JSON oficial SELAE de Primitiva, incluido el escrutinio', () => {
  const result = parseOfficialResultPayload([{
    fecha_sorteo: '2026-12-05 21:00:00',
    id_sorteo: '1330504145',
    game_id: 'LAPR',
    combinacion: '07 - 12 - 23 - 31 - 43 - 48 C(15) R(2)',
    escrutinio: [
      { tipo: 'Especial (6 Aciertos + R)', premio: '0' },
      { tipo: '1ª (6 Aciertos)', premio: '2345678,90' },
      { tipo: '2ª (5 Aciertos + C)', premio: '12345,67' },
      { tipo: '3ª (5 Aciertos)', premio: '1234,56' },
      { tipo: '4ª (4 Aciertos)', premio: '80' },
      { tipo: '5ª (3 Aciertos)', premio: '8' },
      { tipo: 'Reintegro', premio: '1' }
    ]
  }], 'PRIMITIVA', '2026-12-05');

  assert.deepEqual(result.numbers, [7, 12, 23, 31, 43, 48]);
  assert.equal(result.complementario, 15);
  assert.equal(result.reintegro, 2);
  assert.equal(result.prizes[1].prizeAmount, 234567890);
  assert.equal(result.prizes[5].prizeAmount, 800);
  assert.equal(result.source, 'SELAE_OFICIAL');
});

test('normaliza el JSON oficial SELAE de Euromillones y el premio El Millón', () => {
  const result = parseOfficialResultPayload([{
    fecha_sorteo: '2026-12-04 21:26:00',
    id_sorteo: '1330602097',
    game_id: 'EMIL',
    combinacion: '02 - 10 - 16 - 36 - 50 - 09 - 10',
    millon: { combinacion: 'HTW18859', importe: 1000000 },
    escrutinio: [
      { tipo: '1ª 5 + 2', premio: '0' },
      { tipo: '2ª 5 + 1', premio: '275327,28' },
      { tipo: '3ª 5 + 0', premio: '25739,41' },
      { tipo: '4ª 4 + 2', premio: '2166,81' },
      { tipo: '5ª 4 + 1', premio: '134,02' },
      { tipo: '6ª 3 + 2', premio: '80,10' },
      { tipo: '7ª 4 + 0', premio: '46,51' },
      { tipo: '8ª 2 + 2', premio: '18,25' },
      { tipo: '9ª 3 + 1', premio: '12,57' },
      { tipo: '10ª 3 + 0', premio: '10,37' },
      { tipo: '11ª 1 + 2', premio: '8,62' },
      { tipo: '12ª 2 + 1', premio: '5,97' },
      { tipo: '13ª 2 + 0', premio: '4,21' }
    ]
  }], 'EUROMILLONES', '2026-12-04');

  assert.deepEqual(result.numbers, [2, 10, 16, 36, 50]);
  assert.deepEqual(result.stars, [9, 10]);
  assert.equal(result.elMillionCode, 'HTW18859');
  assert.equal(result.elMillionPrizeCents, 100000000);
  assert.equal(result.prizes[1].prizeAmount, 27532728);
});

test('rechaza escrutinios oficiales truncados antes de aceptar el resultado', () => {
  assert.throws(() => parseOfficialResultPayload([{
    fecha_sorteo: '2026-12-05 21:00:00',
    game_id: 'LAPR',
    combinacion: '07 - 12 - 23 - 31 - 43 - 48 C(15) R(2)',
    escrutinio: [{ tipo: '5ª (3 Aciertos)', premio: '8' }]
  }], 'PRIMITIVA', '2026-12-05'), /categorías.*incompletas/i);

  assert.throws(() => parseOfficialResultPayload([{
    fecha_sorteo: '2026-12-04 21:26:00',
    game_id: 'EMIL',
    combinacion: '02 - 10 - 16 - 36 - 50 - 09 - 10',
    millon: { combinacion: 'HTW18859', importe: 1000000 },
    escrutinio: [{ tipo: '13ª 2 + 0', premio: '4,21' }]
  }], 'EUROMILLONES', '2026-12-04'), /categorías.*incompletas/i);
});

test('rechaza el escrutinio oficial si solo la categoría especial menciona reintegro', () => {
  assert.throws(() => parseOfficialResultPayload([{
    fecha_sorteo: '2026-12-05 21:00:00',
    game_id: 'LAPR',
    combinacion: '07 - 12 - 23 - 31 - 43 - 48 C(15) R(2)',
    escrutinio: [
      { tipo: 'Especial (6 + Reint.)', premio: '0' },
      { tipo: '1ª (6 Aciertos)', premio: '1000000' },
      { tipo: '2ª (5 Aciertos + C)', premio: '1000' },
      { tipo: '3ª (5 Aciertos)', premio: '500' },
      { tipo: '4ª (4 Aciertos)', premio: '80' },
      { tipo: '5ª (3 Aciertos)', premio: '8' }
    ]
  }], 'PRIMITIVA', '2026-12-05'), /categorías.*incompletas/i);
});

test('rechaza un complementario SELAE que repite un número principal', () => {
  assert.throws(() => parseOfficialResultPayload([{
    fecha_sorteo: '2026-12-05 21:00:00',
    game_id: 'LAPR',
    combinacion: '01 - 02 - 03 - 04 - 05 - 06 C(1) R(2)',
    escrutinio: [
      { tipo: 'Especial (6 Aciertos + R)', premio: '0' },
      { tipo: '1ª (6 Aciertos)', premio: '1000000' },
      { tipo: '2ª (5 Aciertos + C)', premio: '1000' },
      { tipo: '3ª (5 Aciertos)', premio: '500' },
      { tipo: '4ª (4 Aciertos)', premio: '80' },
      { tipo: '5ª (3 Aciertos)', premio: '8' },
      { tipo: 'Reintegro', premio: '1' }
    ]
  }], 'PRIMITIVA', '2026-12-05'), /complementario.*coincide/i);
});

test('calcula categoría e importe de Euromillones usando la tabla oficial', () => {
  const result = parseOfficialResultPayload([{
    fecha_sorteo: '2026-12-04 21:26:00',
    id_sorteo: '1330602097',
    game_id: 'EMIL',
    combinacion: '01 - 12 - 23 - 34 - 45 - 03 - 11',
    millon: { combinacion: 'ABC12345', importe: 1000000 },
    escrutinio: [
      { tipo: '1ª 5 + 2', premio: '0' },
      { tipo: '2ª 5 + 1', premio: '87654,32' },
      { tipo: '3ª 5 + 0', premio: '25739,41' },
      { tipo: '4ª 4 + 2', premio: '2166,81' },
      { tipo: '5ª 4 + 1', premio: '134,02' },
      { tipo: '6ª 3 + 2', premio: '80,10' },
      { tipo: '7ª 4 + 0', premio: '46,51' },
      { tipo: '8ª 2 + 2', premio: '18,25' },
      { tipo: '9ª 3 + 1', premio: '12,57' },
      { tipo: '10ª 3 + 0', premio: '10,37' },
      { tipo: '11ª 1 + 2', premio: '8,62' },
      { tipo: '12ª 2 + 1', premio: '5,97' },
      { tipo: '13ª 2 + 0', premio: '4' }
    ]
  }], 'EUROMILLONES', '2026-12-04');
  assert.deepEqual(calculateEuromillonesLinePrize({
    result,
    numbers: [1, 12, 23, 34, 45],
    stars: [3, 7]
  }), {
    prizeCents: 8765432,
    category: '5 + 1',
    matchesMain: 5,
    matchesExtra: 1,
    matchedNumbers: [1, 12, 23, 34, 45],
    matchedExtraNumbers: [3],
    elMillionMatch: false
  });
  assert.deepEqual(calculateEuromillonesLinePrize({
    result,
    numbers: [1, 12, 23, 34, 45],
    stars: [8, 7]
  }), {
    prizeCents: 2573941,
    category: '5 + 0',
    matchesMain: 5,
    matchesExtra: 0,
    matchedNumbers: [1, 12, 23, 34, 45],
    matchedExtraNumbers: [],
    elMillionMatch: false
  });
  assert.deepEqual(calculateEuromillonesLinePrize({
    result,
    numbers: [1, 12],
    stars: [],
    elMillionCode: 'ABC12345'
  }), {
    prizeCents: 100000400,
    category: '2 + 0',
    matchesMain: 2,
    matchesExtra: 0,
    matchedNumbers: [1, 12],
    matchedExtraNumbers: [],
    elMillionMatch: true
  });
});

test('mantiene loteriasAPI como fuente primaria cuando responde bien', async () => {
  const primary = { game: 'PRIMITIVA', date: '2026-12-05', source: 'LOTERIASAPI' };
  const result = await fetchResultWithFallback({
    draw: { game: 'PRIMITIVA', date: '2026-12-05' },
    fetchPrimary: async () => primary,
    fetchOfficial: async () => assert.fail('no debe llamar a SELAE si la fuente primaria funciona')
  });
  assert.equal(result, primary);
});

test('usa SELAE cuando falla loteriasAPI y conserva el error de ambos proveedores si también falla', async () => {
  const draw = { game: 'PRIMITIVA', date: '2026-12-05' };
  const official = { game: draw.game, date: draw.date, source: 'SELAE_OFICIAL' };
  assert.equal(await fetchResultWithFallback({
    draw,
    fetchPrimary: async () => { throw new Error('HTTP 402'); },
    fetchOfficial: async () => official
  }), official);

  await assert.rejects(fetchResultWithFallback({
    draw,
    fetchPrimary: async () => { throw new Error('HTTP 402'); },
    fetchOfficial: async () => { throw new Error('HTTP 403'); }
  }), /loteriasAPI: HTTP 402; SELAE: HTTP 403/i);
});

test('el adaptador oficial rechaza una respuesta HTTP 403 sin interpretarla como resultado', async () => {
  await assert.rejects(fetchOfficialResult({ game: 'PRIMITIVA', date: '2026-12-05' }, async (url) => {
    assert.equal(url, buildOfficialResultsUrl('PRIMITIVA', '2026-12-05'));
    return { ok: false, status: 403 };
  }), /SELAE respondió HTTP 403/i);
});

test('el adaptador descarga y valida el JSON del endpoint oficial', async () => {
  const payload = [{
    fecha_sorteo: '2026-12-05 21:00:00',
    id_sorteo: '1330504145',
    game_id: 'LAPR',
    combinacion: '07 - 12 - 23 - 31 - 43 - 48 C(15) R(2)',
    escrutinio: [
      { tipo: 'Especial (6 Aciertos + R)', premio: '0' },
      { tipo: '1ª (6 Aciertos)', premio: '2345678,90' },
      { tipo: '2ª (5 Aciertos + C)', premio: '12345,67' },
      { tipo: '3ª (5 Aciertos)', premio: '1234,56' },
      { tipo: '4ª (4 Aciertos)', premio: '80' },
      { tipo: '5ª (3 Aciertos)', premio: '8' },
      { tipo: 'Reintegro', premio: '1' }
    ]
  }];
  const result = await fetchOfficialResult({ game: 'PRIMITIVA', date: '2026-12-05' }, async (url, options) => {
    assert.equal(url, buildOfficialResultsUrl('PRIMITIVA', '2026-12-05'));
    assert.equal(options.headers.Accept, 'application/json');
    return { ok: true, text: async () => JSON.stringify(payload) };
  });
  assert.deepEqual(result.numbers, [7, 12, 23, 31, 43, 48]);
  assert.equal(result.prizes[5].prizeAmount, 800);
});
