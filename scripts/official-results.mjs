import { hasCompletePrizeTable } from './weekly-prizes-lib.mjs';

const OFFICIAL_SERVICE_URL = 'https://www.loteriasyapuestas.es/servicios/fechav3';
const MAX_RESPONSE_BYTES = 1_000_000;
export const EL_MILLON_PRIZE_CENTS = 100_000_000;
const CATEGORY_COMBINATIONS = new Set([
  '5+2', '5+1', '5+0', '4+2', '4+1', '3+2', '4+0',
  '2+2', '3+1', '3+0', '1+2', '2+1', '2+0'
]);

const GAME_CONFIG = {
  PRIMITIVA: { gameId: 'LAPR', mainCount: 6 },
  EUROMILLONES: { gameId: 'EMIL', mainCount: 5 }
};

export const buildOfficialResultsUrl = (game, drawDate) => {
  const config = GAME_CONFIG[game];
  if (!config) throw new Error(`Juego no admitido por SELAE: ${game}.`);
  if (!isValidDateKey(drawDate)) throw new Error(`Fecha no válida para SELAE: ${drawDate}.`);
  const url = new URL(OFFICIAL_SERVICE_URL);
  url.searchParams.set('game_id', config.gameId);
  url.searchParams.set('fecha_sorteo', drawDate.replaceAll('-', ''));
  return url.toString();
};

export const fetchOfficialResult = async (draw, fetchImpl = fetch) => {
  const url = buildOfficialResultsUrl(draw.game, draw.date);
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'loto-sync/0.1 (official results fallback)'
    },
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error(`SELAE respondió HTTP ${response.status} para ${draw.game} ${draw.date}.`);
  const body = await response.text();
  if (Buffer.byteLength(body, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('La respuesta de SELAE supera el tamaño permitido.');
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error('SELAE devolvió una respuesta JSON no válida.');
  }
  return parseOfficialResultPayload(payload, draw.game, draw.date);
};

export const fetchResultWithFallback = async ({ draw, fetchPrimary, fetchOfficial = fetchOfficialResult }) => {
  if (typeof fetchPrimary !== 'function') return fetchOfficial(draw);
  try {
    return await fetchPrimary(draw);
  } catch (apiError) {
    try {
      return await fetchOfficial(draw);
    } catch (officialError) {
      throw new Error(
        `No se pudo obtener ${draw.game} ${draw.date}: loteriasAPI: ${errorMessage(apiError)}; SELAE: ${errorMessage(officialError)}`,
        { cause: officialError }
      );
    }
  }
};

export const parseOfficialResultPayload = (payload, game, expectedDate) => {
  const config = GAME_CONFIG[game];
  const data = Array.isArray(payload) ? payload[0] : null;
  if (!config || !isValidDateKey(expectedDate) || !data || typeof data !== 'object') {
    throw new Error('Resultado oficial incompleto o parámetros no válidos.');
  }
  if (data.game_id !== config.gameId) throw new Error(`El juego del resultado oficial no coincide con ${game}.`);
  if (String(data.fecha_sorteo ?? '').slice(0, 10) !== expectedDate) {
    throw new Error(`La fecha del resultado oficial no coincide con ${expectedDate}.`);
  }

  const combination = String(data.combinacion ?? '');
  const mainCombination = game === 'PRIMITIVA' ? combination.split(/\bC\s*\(/i)[0].split(/\bR\s*\(/i)[0] : combination;
  const combinationNumbers = [...mainCombination.matchAll(/[0-9]{1,2}/g)].map(([value]) => Number(value));
  const numberCount = game === 'PRIMITIVA' ? 6 : 7;
  if (combinationNumbers.length !== numberCount) throw new Error(`Resultado oficial incompleto: combinación de ${game} no válida.`);
  const numbers = combinationNumbers.slice(0, config.mainCount);
  const stars = game === 'EUROMILLONES' ? combinationNumbers.slice(5, 7) : [];
  const maxMainNumber = game === 'PRIMITIVA' ? 49 : 50;
  if (numbers.some((number) => number < 1 || number > maxMainNumber) || new Set(numbers).size !== config.mainCount) {
    throw new Error(`Resultado oficial incompleto: combinación de ${game} no válida.`);
  }
  if (game === 'EUROMILLONES' && (stars.some((number) => number < 1 || number > 12) || new Set(stars).size !== 2)) {
    throw new Error('Resultado oficial incompleto: estrellas de Euromillones no válidas.');
  }

  const prizeRows = data.escrutinio;
  if (!Array.isArray(prizeRows) || prizeRows.length === 0) {
    throw new Error('Resultado oficial incompleto: SELAE no publica un escrutinio reconocible.');
  }
  const prizes = prizeRows.map((row) => {
    const categoryName = String(row?.tipo ?? '').trim();
    const prizeAmount = parseSpanishEurosToCents(row?.premio);
    if (!categoryName || prizeAmount === null) throw new Error('Resultado oficial incompleto: hay una categoría sin importe válido.');
    return { categoryName, prizeAmount };
  });
  if (!hasCompletePrizeTable(game, prizes)) {
    throw new Error(`Resultado oficial incompleto: categorías del escrutinio de ${game} incompletas.`);
  }

  const complementario = game === 'PRIMITIVA' ? extractCombinationNumber(combination, /C\s*\(([0-9]{1,2})\)/i, 1, 49) : null;
  const reintegro = game === 'PRIMITIVA' ? extractCombinationNumber(combination, /R\s*\(([0-9])\)/i, 0, 9) : null;
  const millon = data.millon && typeof data.millon === 'object' ? data.millon : {};
  const elMillionCode = game === 'EUROMILLONES' ? String(millon.combinacion ?? '').trim().toUpperCase() : null;
  const elMillionPrizeCents = game === 'EUROMILLONES' ? parseSpanishEurosToCents(millon.importe) : null;
  if (game === 'PRIMITIVA' && complementario !== null && numbers.includes(complementario)) {
    throw new Error('Resultado oficial incoherente: el complementario coincide con un número principal.');
  }
  if (game === 'PRIMITIVA' && (complementario === null || reintegro === null)) {
    throw new Error('Resultado oficial incompleto: faltan el complementario o el reintegro.');
  }
  if (game === 'EUROMILLONES' && (!/^[A-Z0-9]{8}$/.test(elMillionCode) || elMillionPrizeCents === null || elMillionPrizeCents <= 0)) {
    throw new Error('Resultado oficial incompleto: falta el código o el importe de El Millón.');
  }

  return {
    game,
    date: expectedDate,
    drawId: String(data.id_sorteo ?? ''),
    numbers,
    stars,
    complementario,
    reintegro,
    elMillionCode,
    elMillionPrizeCents,
    prizes,
    source: 'SELAE_OFICIAL'
  };
};

export const calculateEuromillonesLinePrize = ({ result, numbers, stars, elMillionCode = null }) => {
  const matchedNumbers = numbers.filter((number) => result.numbers.includes(number));
  const matchedExtraNumbers = stars.filter((number) => result.stars.includes(number));
  const matchesMain = matchedNumbers.length;
  const matchesExtra = matchedExtraNumbers.length;
  const elMillionMatch = Boolean(elMillionCode && result.elMillionCode && elMillionCode === result.elMillionCode);
  const elMillionPrizeCents = elMillionMatch ? result.elMillionPrizeCents ?? EL_MILLON_PRIZE_CENTS : 0;
  const combination = `${matchesMain}+${matchesExtra}`;
  if (!CATEGORY_COMBINATIONS.has(combination)) {
    return { prizeCents: elMillionPrizeCents, category: null, matchesMain, matchesExtra, matchedNumbers, matchedExtraNumbers, elMillionMatch };
  }

  const prize = result.prizes.find((item) => {
    const category = String(item.categoryName ?? '').match(/(?:^|\D)([1-5])\s*\+\s*([0-2])(?:\D|$)/);
    return category?.[1] === String(matchesMain) && category?.[2] === String(matchesExtra);
  });
  const prizeCents = prize?.prizeAmount;
  if (!Number.isSafeInteger(prizeCents) || prizeCents <= 0) {
    throw new Error(`Importe oficial no disponible para la categoría ${matchesMain} + ${matchesExtra}.`);
  }
  return {
    prizeCents: prizeCents + elMillionPrizeCents,
    category: `${matchesMain} + ${matchesExtra}`,
    matchesMain,
    matchesExtra,
    matchedNumbers,
    matchedExtraNumbers,
    elMillionMatch
  };
};

function extractCombinationNumber(combination, pattern, min, max) {
  const match = combination.match(pattern);
  if (!match) return null;
  const value = Number(match[1]);
  return value >= min && value <= max ? value : null;
}

function parseSpanishEurosToCents(value) {
  const text = String(value ?? '').trim();
  if (!/^(?:[0-9]+|[0-9]{1,3}(?:\.[0-9]{3})+)(?:,[0-9]{1,2})?$/.test(text)) return null;
  const [whole, fraction = '00'] = text.replaceAll('.', '').split(',');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

function isValidDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
