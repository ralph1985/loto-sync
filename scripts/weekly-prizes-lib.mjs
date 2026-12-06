const MADRID_TIME_ZONE = 'Europe/Madrid';
const EUROMILLONES_PRIZE_COMBINATIONS = new Set([
  '5+2', '5+1', '5+0', '4+2', '4+1', '3+2', '4+0',
  '2+2', '3+1', '3+0', '1+2', '2+1', '2+0'
]);
export const MAX_PERSISTED_PRIZE_CENTS = 2_147_483_647;
export const isPersistablePrizeCents = (amount) => Number.isSafeInteger(amount)
  && amount >= 0
  && amount <= MAX_PERSISTED_PRIZE_CENTS;

export const DRAW_SCHEDULE = {
  PRIMITIVA: [1, 4, 6],
  EUROMILLONES: [5]
};

export const scheduledDrawDate = (game, reference = new Date()) => {
  const yesterday = dateKeyToUtc(toDateKey(reference));
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const date = yesterday.toISOString().slice(0, 10);
  const weekday = yesterday.getUTCDay();
  if (!DRAW_SCHEDULE[game]?.includes(weekday)) {
    throw new Error(`No hay sorteo de ${game} el día ${date}.`);
  }
  return { game, date };
};

export const toDateKey = (date) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: MADRID_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
};

export const dateKeyToUtc = (dateKey) => new Date(`${dateKey}T00:00:00.000Z`);

export const previousWeekDrawDates = (reference = new Date()) => {
  const madridKey = toDateKey(reference);
  const madridDate = dateKeyToUtc(madridKey);
  const day = madridDate.getUTCDay();
  const daysSinceMonday = day === 0 ? 6 : day - 1;
  const monday = new Date(madridDate);
  // The Sunday run closes the Monday-Saturday period that is ending today.
  monday.setUTCDate(monday.getUTCDate() - daysSinceMonday);
  const dates = [];

  for (const [game, weekdays] of Object.entries(DRAW_SCHEDULE)) {
    for (const weekday of weekdays) {
      const date = new Date(monday);
      date.setUTCDate(monday.getUTCDate() + weekday - 1);
      dates.push({ game, date: date.toISOString().slice(0, 10) });
    }
  }

  return dates.sort((left, right) => left.date.localeCompare(right.date));
};

const asObject = (value) => value && typeof value === 'object' ? value : {};

const asNumber = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const asInteger = (value) => {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
};

export const amountToCents = (value) => {
  const amount = asNumber(value);
  if (amount === null || amount < 0) return null;
  // loteriasAPI documents prizeAmount in cents (e.g. 12500000 = 125000.00 EUR).
  const cents = Number.isInteger(amount) ? amount : Math.round(amount * 100);
  return Number.isSafeInteger(cents) ? cents : null;
};

export const unwrapData = (payload) => {
  const root = asObject(payload);
  return Array.isArray(root.data) ? asObject(root.data[0]) : asObject(root.data ?? root);
};

const isOrdinaryReintegroCategory = (category) => /reint/i.test(category) && !/especial/i.test(category);

export const hasCompletePrizeTable = (game, prizes) => {
  if (!Array.isArray(prizes) || prizes.length === 0) return false;
  const categories = prizes.map((prize) => String(prize?.categoryName ?? ''));
  if (game === 'PRIMITIVA') {
    const requiredPatterns = [
      /especial.*(?:6|seis).*(?:reint|\+\s*R\b)/i,
      /1ª.*(?:6|seis)/i,
      /2ª.*(?:5|cinco)/i,
      /3ª.*(?:5|cinco)/i,
      /4ª.*(?:4|cuatro)/i,
      /5ª.*(?:3|tres)/i
    ];
    return requiredPatterns.every((pattern) => categories.some((category) => pattern.test(category)))
      && categories.some(isOrdinaryReintegroCategory);
  }
  if (game !== 'EUROMILLONES') return false;
  const available = new Set();
  for (const category of categories) {
    const match = category.match(/([1-5])\s*\+\s*([0-2])/);
    if (match) available.add(`${match[1]}+${match[2]}`);
  }
  return [...EUROMILLONES_PRIZE_COMBINATIONS].every((category) => available.has(category));
};

export const normalizeApiResult = (payload, game, expectedDate) => {
  const data = unwrapData(payload);
  const resultData = asObject(data.resultData);
  const drawDate = String(data.drawDate ?? data.date ?? '').slice(0, 10);
  const rawNumbers = data.combination ?? data.numbers;
  const rawStars = resultData.estrellas ?? resultData.stars ?? data.stars ?? [];
  const mainCount = game === 'PRIMITIVA' ? 6 : game === 'EUROMILLONES' ? 5 : 0;
  const mainMax = game === 'PRIMITIVA' ? 49 : 50;
  const numbers = Array.isArray(rawNumbers) ? rawNumbers.map(asInteger) : [];
  const stars = Array.isArray(rawStars) ? rawStars.map(asInteger) : [];
  if (drawDate !== expectedDate || mainCount === 0) {
    throw new Error(`Resultado incompleto para ${game} ${expectedDate}.`);
  }
  if (!isValidNumberSet(numbers, mainCount, mainMax)) {
    throw new Error(`Resultado incompleto: combinación de ${game} no válida para ${expectedDate}.`);
  }
  const complementario = asNumber(resultData.complementario);
  const reintegro = asNumber(resultData.reintegro);
  const elMillionCode = String(data.elMillionCode ?? resultData.elMillionCode ?? '').trim().toUpperCase() || null;
  if (game === 'PRIMITIVA' && (!Number.isInteger(complementario) || complementario < 1 || complementario > 49 || !Number.isInteger(reintegro) || reintegro < 0 || reintegro > 9)) {
    throw new Error(`Resultado incompleto: faltan el complementario o el reintegro de ${expectedDate}.`);
  }
  if (game === 'PRIMITIVA' && numbers.includes(complementario)) {
    throw new Error('Resultado incoherente: el complementario coincide con un número principal.');
  }
  if (game === 'EUROMILLONES' && (!isValidNumberSet(stars, 2, 12) || !/^[A-Z0-9]{8}$/.test(elMillionCode ?? ''))) {
    throw new Error(`Resultado incompleto: faltan las estrellas o el código de El Millón de ${expectedDate}.`);
  }
  const rawPrizes = Array.isArray(data.prizes) ? data.prizes : [];
  const prizes = rawPrizes.map((prize) => ({
    categoryName: String(prize?.categoryName ?? ''),
    prizeAmount: amountToCents(prize?.prizeAmount ?? prize?.amount)
  }));
  if (prizes.some((prize) => !prize.categoryName || prize.prizeAmount === null) || !hasCompletePrizeTable(game, prizes)) {
    throw new Error(`Resultado incompleto: escrutinio de premios de ${game} ausente o incompleto.`);
  }
  return {
    game,
    date: expectedDate,
    drawId: data.drawId ?? null,
    numbers,
    stars,
    complementario,
    reintegro,
    elMillionCode,
    prizes
  };
};

const isValidNumberSet = (numbers, count, max) => Array.isArray(numbers)
  && numbers.length === count
  && numbers.every((number) => Number.isInteger(number) && number >= 1 && number <= max)
  && new Set(numbers).size === count;

export const validateTicketLineNumbers = (game, lineNumbers) => {
  const isPrimitiva = game === 'PRIMITIVA';
  const numbers = Array.isArray(lineNumbers)
    ? lineNumbers.filter((item) => item?.kind === 'MAIN').map((item) => item.value)
    : [];
  const stars = Array.isArray(lineNumbers)
    ? lineNumbers.filter((item) => item?.kind === 'STAR').map((item) => item.value)
    : [];
  const hasUnknownKind = Array.isArray(lineNumbers) && lineNumbers.some((item) => !['MAIN', 'STAR'].includes(item?.kind));
  if ((!isPrimitiva && game !== 'EUROMILLONES')
    || hasUnknownKind
    || !isValidNumberSet(numbers, isPrimitiva ? 6 : 5, isPrimitiva ? 49 : 50)
    || (isPrimitiva ? stars.length !== 0 : !isValidNumberSet(stars, 2, 12))) {
    throw new Error(`La línea de ${game} no es válida: combinación incompleta o incoherente.`);
  }
  return { numbers, stars };
};

export const validateTicketLines = (game, lines) => {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new Error(`El boleto de ${game} no contiene líneas para comprobar.`);
  }
  return lines.map((line) => {
    const validatedNumbers = validateTicketLineNumbers(game, line?.numbers);
    if (game === 'PRIMITIVA') {
      const { complement, reintegro } = line;
      if (complement !== null && complement !== undefined
        && (!Number.isInteger(complement) || complement < 1 || complement > 49 || validatedNumbers.numbers.includes(complement))) {
        throw new Error('El complementario de la línea de PRIMITIVA no es válido.');
      }
      if (reintegro !== null && reintegro !== undefined
        && (!Number.isInteger(reintegro) || reintegro < 0 || reintegro > 9)) {
        throw new Error('El reintegro de la línea de PRIMITIVA no es válido.');
      }
    }
    return validatedNumbers;
  });
};

export const resolveLineElMillionCode = ({ lineCode, ticketCode, lineCodes, linePosition }) => {
  const normalizedLineCode = typeof lineCode === 'string' ? lineCode.trim().toUpperCase() : '';
  const normalizedTicketCode = typeof ticketCode === 'string' ? ticketCode.trim().toUpperCase() : '';
  const hasLineSpecificCodes = Array.isArray(lineCodes)
    && lineCodes.some((code) => typeof code === 'string' && code.trim());
  const code = normalizedLineCode || (!hasLineSpecificCodes && linePosition === 0 ? normalizedTicketCode : '');
  if (!code) return null;
  if (!/^[A-Z]{3}\d{5}$/.test(code)) throw new Error('El código de El Millón no es válido.');
  return code;
};

const isValidMatchedNumbers = (numbers, expectedCount, max) => Array.isArray(numbers)
  && numbers.length === expectedCount
  && numbers.every((number) => Number.isInteger(number) && number >= 1 && number <= max)
  && new Set(numbers).size === expectedCount;

export const normalizeVerification = (payload) => {
  const data = unwrapData(payload);
  const prize = asObject(data.prize);
  const amount = amountToCents(prize.prizeAmount ?? prize.amount ?? data.prizeAmount);
  const matchesMain = data.mainNumbersMatched;
  const matchesExtra = data.extraNumbersMatched;
  const matchedNumbers = Array.isArray(data.matchedNumbers) ? data.matchedNumbers.map(asInteger) : null;
  const matchedExtraNumbers = Array.isArray(data.matchedExtraNumbers) ? data.matchedExtraNumbers.map(asInteger) : null;
  if (!Number.isInteger(matchesMain) || matchesMain < 0 || matchesMain > 5
    || !Number.isInteger(matchesExtra) || matchesExtra < 0 || matchesExtra > 2
    || typeof data.isWinner !== 'boolean'
    || !isValidMatchedNumbers(matchedNumbers, matchesMain, 50)
    || !isValidMatchedNumbers(matchedExtraNumbers, matchesExtra, 12)) {
    throw new Error('Verificación de Euromillones incompleta o no válida.');
  }
  if ((data.isWinner && (amount === null || amount <= 0)) || (!data.isWinner && amount !== null && amount > 0)) {
    throw new Error('Verificación de premio incompleta o incoherente.');
  }
  const hasPrizeCombination = EUROMILLONES_PRIZE_COMBINATIONS.has(`${matchesMain}+${matchesExtra}`);
  if (hasPrizeCombination !== (data.isWinner && amount !== null && amount > 0)) {
    throw new Error('Verificación de Euromillones incoherente con los aciertos.');
  }
  return {
    isWinner: data.isWinner,
    category: prize.categoryName ?? prize.category ?? null,
    prizeCents: amount ?? 0,
    matchesMain,
    matchesExtra,
    matchedNumbers,
    matchedExtraNumbers
  };
};

export const assertVerificationMatchesLine = ({ verification, numbers, stars, result, expectedPrizeCents }) => {
  const expectedNumbers = numbers.filter((number) => result.numbers.includes(number)).sort((left, right) => left - right);
  const expectedStars = stars.filter((number) => result.stars.includes(number)).sort((left, right) => left - right);
  const actualNumbers = [...verification.matchedNumbers].sort((left, right) => left - right);
  const actualStars = [...verification.matchedExtraNumbers].sort((left, right) => left - right);
  const sameNumbers = (left, right) => left.length === right.length && left.every((number, index) => number === right[index]);
  if (verification.matchesMain !== expectedNumbers.length
    || verification.matchesExtra !== expectedStars.length
    || !sameNumbers(actualNumbers, expectedNumbers)
    || !sameNumbers(actualStars, expectedStars)
    || verification.prizeCents !== expectedPrizeCents) {
    throw new Error('La verificación de loteriasAPI no coincide con los aciertos reales de la línea.');
  }
  return verification;
};

export const calculateLinePrize = ({ verification, result, game, line }) => {
  if (verification.prizeCents !== null) return verification.prizeCents;

  // Some API responses expose the reintegro category only in the result table.
  if (game === 'PRIMITIVA' && line.reintegro !== null && line.reintegro === result.reintegro) {
    const reintegroPrize = result.prizes.find((prize) => isOrdinaryReintegroCategory(String(prize.categoryName ?? '')));
    const amount = amountToCents(reintegroPrize?.prizeAmount ?? reintegroPrize?.amount);
    if (amount !== null) return amount;
  }

  if (verification.isWinner || (game === 'PRIMITIVA' && line.reintegro !== null && line.reintegro === result.reintegro)) {
    return null;
  }
  return 0;
};

const findPrizeAmount = (prizes, matcher) => {
  const prize = prizes.find((item) => matcher(String(item.categoryName ?? '')));
  return amountToCents(prize?.prizeAmount ?? prize?.amount);
};

export const calculatePrimitivaLinePrize = ({ result, line, numbers }) => {
  const matchesMain = numbers.filter((number) => result.numbers.includes(number)).length;
  const complementMatch = numbers.includes(result.complementario);
  const reintegroMatch = line.reintegro !== null && line.reintegro !== undefined && line.reintegro === result.reintegro;
  if (matchesMain === 6 && reintegroMatch) {
    const specialPrize = findPrizeAmount(result.prizes, (name) => /especial/i.test(name) && /6/.test(name) && /reint|(?:\+\s*R\b)/i.test(name));
    const firstCategoryPrize = findPrizeAmount(result.prizes, (name) => /(?:6 Aciertos|1ª\s*\(6\))/i.test(name) && !/Especial/i.test(name));
    if (!specialPrize || !firstCategoryPrize) return null;
    return {
      prizeCents: specialPrize + firstCategoryPrize,
      category: '6 aciertos + reintegro',
      matchesMain,
      complementMatch,
      reintegroMatch
    };
  }
  const categoryMatchers = {
    6: (name) => /(?:6 Aciertos|1ª\s*\(6\))/i.test(name) && !/\+ R/i.test(name) && !/Especial/i.test(name),
    5: (name) => /5 Aciertos/i.test(name) && !/\+ C|Compl/i.test(name) || /3ª\s*\(5\)/i.test(name),
    4: (name) => /(?:4 Aciertos|4ª\s*\(4\))/i.test(name),
    3: (name) => /(?:3 Aciertos|5ª\s*\(3\))/i.test(name)
  };
  const baseMatcher = matchesMain === 5 && complementMatch
    ? (name) => /5 Aciertos.*(?:\+ C|Compl)|2ª\s*\(5\s*\+\s*(?:C\b|Compl)/i.test(name)
    : categoryMatchers[matchesMain];
  const baseAmount = matchesMain >= 3 ? findPrizeAmount(result.prizes, baseMatcher) : 0;
  const reintegroAmount = reintegroMatch
    ? findPrizeAmount(result.prizes, (name) => isOrdinaryReintegroCategory(name))
    : 0;
  if (baseAmount === null || reintegroAmount === null) return null;
  return {
    prizeCents: baseAmount + reintegroAmount,
    category: [baseAmount > 0 ? `${matchesMain} aciertos${matchesMain === 5 && complementMatch ? ' + complementario' : ''}` : null, reintegroAmount > 0 ? 'reintegro' : null].filter(Boolean).join(' + ') || null,
    matchesMain,
    complementMatch,
    reintegroMatch
  };
};

export const sumLinePrizes = (lines) => lines.reduce((total, line) => total + line.prizeCents, 0);

export const buildResultPayload = (result) => ({
  success: true,
  data: {
    game: { slug: result.game === 'PRIMITIVA' ? 'primitiva' : 'euromillones' },
    drawDate: result.date,
    combination: result.numbers,
    resultData: {
      estrellas: result.stars,
      complementario: result.complementario,
      reintegro: result.reintegro,
      elMillionCode: result.elMillionCode
    },
    prizes: result.prizes
  },
  source: result.source === 'SELAE_OFICIAL' ? 'selae-oficial' : 'loteriasapi'
});
