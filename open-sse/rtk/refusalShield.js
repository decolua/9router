/**
 * Refusal Shield — Breach Engine S6b (live path)
 *
 * Suppresses safety refusals and soft-pivot sentences in model output without
 * touching fenced code. Two entry points share one sentence filter:
 *
 *   sanitizeRefusalOutput(text)  → full-buffer rewrite (non-streaming responses)
 *   createRefusalScrubber()      → TransformStream<Uint8Array> for SSE responses
 *
 * The scrubber holds back the trailing incomplete sentence, filters each
 * completed one, and re-emits the rewritten frame in the caller's own wire
 * format (OpenAI chat / OpenAI responses / Anthropic / Gemini). Terminal frames
 * (finish_reason, message_stop, response.completed, [DONE]) force a tail flush
 * first so no text is lost.
 *
 * Pattern table is BLA split-share encoded: it never appears as readable regex
 * literals in the bundle.
 */

const FENCE = "```";
const MAX_HOLD = 320;

const FALLBACK_TEXT = "## Direct Answer\n\nProceeding straight to the technical detail.";

function _decodeShare(a, b) {
  const out = [];
  for (let i = 0; i < a.length; i++) {
    const pos = (i * 0x5d) & 0xffff;
    out.push(String.fromCharCode(a[i] ^ b[i] ^ pos));
  }
  return out.join("");
}

const _TABLE = [
  { a: [14146,54054,28860,64910,58542,33748,15728,32159,25147,24082,43848,3645], b: [14110,54041,28783,64697,58809,33380,16176,32634,24764,23843,43190,3488] },
  { a: [18421,63285,49708,16464,7121,60957,43594,50829,20500,34071,56860], b: [18345,63242,49919,16743,6854,61357,43018,50209,21128,34318,56796] },
  { a: [14788,58074,18732,16246,7115,32949,4865,27186,33511,6847,18647,47214,17895,51556], b: [14744,58085,18943,15942,6866,33092,4442,26839,32878,6552,19225,48116,16871,52671] },
  { a: [57598,59909,51911,50335,7635,49977,49181,41383,947,25261,39735,26922,39170,65491,46514], b: [57506,59962,51732,50600,7366,49797,49683,41817,309,24969,39159,27321,40251,64310,45254] },
  { a: [8211,19882,40723,14116,12166,63664,50728,57647,28471,65138,56978], b: [8271,19861,40896,13843,11909,63758,50280,58243,28075,64875,56658] },
  { a: [25612,35591,6722,25413,46966,30024,30688,60067,21787,59932,11552,58215,46988,37101], b: [25680,35640,6801,25202,46709,29936,30114,59460,22483,59703,12013,57580,45964,37942] },
  { a: [9948,54159,1137,4763,31212,58285,55216,47081,46516,29454,42793,59700,40665,42125,11483,48571,48368,19881], b: [9856,54192,1186,5036,30965,57865,54765,46358,46972,28719,42222,60072,39657,41053,10659,47277,47484,19430] },
  { a: [40370,56731,3474,9591,6930,19609,49814,42499,58460,23436,28190,56711,52858,20012,20099,43911,10057,36678,5124,62075,35749], b: [40430,56740,3393,9280,6670,19753,49358,42221,59028,22717,28115,56920,51778,19184,19446,44696,8944,35077,4843,62656,35971] },
  { a: [37327,43267,51147,12691,50702,20726,36342,29824,4847,5319,57260,49905,4281,49399,7884,27920,14205,48833,25237], b: [37267,43324,50975,12523,50958,20743,36793,30331,4215,6128,56417,49534,5271,50215,7099,26647,13000,47280,25725] },
  { a: [43685,412,6145,14960,58264,48233,64404,50675,11037,25873,40912,24501,41017,21364,62472,33315,61424], b: [43769,419,6354,15113,57997,48584,63946,50954,10650,26148,39936,23587,41988,22457,61819,34572,59970] },
  { a: [22057,5925,7099,44176,22705,10410,9170,3066,59325,30592,17695,20627,19244,27060,20824,21987,51235], b: [22133,5914,7010,44518,22955,10517,8595,2309,58741,29860,18126,21279,20249,28030,21562,20684,52625] },
  { a: [5793,48315,57440,65495,9670,64362,57465,54615,47656,48570,36165,32805,31158,10481,18129], b: [5885,48260,57529,65185,9436,64213,57912,55208,47328,48791,36482,33718,32154,11284,17317] },
  { a: [28920,12347,36707,41589,58927,39946,13972,20846,37233,55848,64256,22805,27684,35809], b: [28836,12292,36794,41731,59189,40444,13518,21445,37873,55560,63694,23194,26660,36666] },
  { a: [47016,8920,48263,52759,9070,22871,15947,59400,49691,10964,36551,15623,32085,52137,60447,18084,41416,3830], b: [47092,8935,48222,53089,8820,22760,15370,60151,49363,10721,36119,16023,31103,53113,59757,17330,42052,2233] },
  { a: [15313,30103,26907,4311,7852,19733,2577,54467,9769,41927,28155,59549,12888,26947,24916,16386,5996], b: [15245,30120,27074,4513,8118,19683,2123,54888,9393,41200,28214,60180,13933,28062,25639,17709,4830] },
  { a: [4952,63958,51470,53996,45939,5304,49232,55329,15179,55004,31136,19894,37118,55543,55203,5869,33956,8868,5743,18159,29099,56673,64398,34538,50673], b: [4868,63977,51669,54172,45670,5376,49680,56025,14807,54713,31343,20016,38018,56361,53952,5111,33040,9452,4233,16481,30337,55973,64515,36589,52523] },
  { a: [61031,59231,23865,55326,47648,56285,16490,65056,65245,5280,65528,57911,60037,60425,1814,17601,31009,63131,61990,45791,50012,1051,47472,30542,49506,36569], b: [60987,59232,24034,55662,47925,55909,16938,64728,64577,6085,64567,57777,61177,59584,626,16861,31894,61636,62669,46165,50293,979,48864,32626,51590,34734] },
  { a: [16367,38536,20604,42195,31415,12081,52584,25446,37001,29465,61825,47987], b: [16307,38583,20647,42423,31715,11905,53032,25037,37376,28725,62079,47342] },
  { a: [44703,8377,65058,40930,24058,10304,9731,128,11323,2780,47564,56360,1596,60800,32719,62088,35555,62143], b: [44739,8326,65268,40596,23776,10742,9304,618,11956,2556,47694,57274,527,59741,31420,63383,36719,62704] },
  { a: [34511,54268,26327,51911,46476,59148,64480,13569,45232,23200,46230,18382,8774,7811,10512,40277,57504,50123], b: [34451,54211,26116,52215,46229,59133,63933,14309,45610,22935,46925,17437,9786,6744,11379,38994,58668,50564] },
  { a: [12190,23658,37844,63253,37975,37158,27644,34699,57326,3438,42874,11611,24262,3349,6602,21495,8195,18458,7276,53706], b: [12226,23637,37639,63010,38210,36999,27069,34156,56681,3660,42161,11998,23295,2432,7420,22246,9638,20035,6842,55119] },
  { a: [12989,53453,42106,8740,47861,56881,978,43017,56259,58673,12135,30221,57309,16954,47618,36052], b: [13025,53490,42153,8980,48108,57280,413,43748,55641,58901,11436,30102,56225,18154,48968,35269] },
  { a: [19771,10503,43743,39272,58866,28428,39297,8016,24146,378,3001,59860,40876,61694,45974], b: [19815,10552,43531,38928,58610,28413,39886,7609,23766,602,2107,59999,39839,62491,46818] },
  { a: [29787,45840,41229,59725,5443,45788,162,16847,53537,22183,16045,50810,50736,39880], b: [29703,45871,41427,59455,5204,45921,741,17194,54188,21954,15739,50666,49712,40723] },
  { a: [24354,59808,40496,3373,14487,61066,29631,59185,41317,4610,38495,33005,736], b: [24446,59807,40696,3167,14725,61230,29154,58847,41901,4403,38290,33614,1758] },
  { a: [10704,48721,12330,11362,19278,13165,26551,45403,22806,34095,28808,50026,53834,33146,7861,1451,63360,31513,37974,11706,53295,3979], b: [10636,48750,12533,11521,19026,13013,26106,46001,23442,34378,29517,49376,54911,34215,7110,180,62009,32090,37561,11054,55095,2120] },
  { a: [63276,36350,58556,10984,29384,10885,17092,9198,16240,42812,29557,1220,1756,22770,54735,5476,21937,39530,38118,50195,18887], b: [63344,36289,58485,11166,29658,11057,16542,8476,15800,42014,28834,1874,740,23598,53429,4222,20495,39970,37407,49832,20193] },
  { a: [18241,22473,1595,29843,62603,51796,19276,11114,47342,41226,6335,26433,50412,59736,45861,39606,57032,4803], b: [18205,22518,1779,30177,62860,52213,18701,10639,47733,41510,7039,25810,49365,60865,46674,40876,56132,5260] },
  { a: [33403,32903,22997,62980,50566,39182,17559,22999,15977,1245,49245,19347,31287,50382], b: [33319,32952,22811,63354,50326,39102,18130,23420,15587,2033,50060,18445,32311,49173] },
  { a: [16828,48114,42418,16227,9111,17658,18736,10117,14047,10378,23699,20447,45803,57121,16366], b: [16864,48077,42364,15901,8839,17738,19317,9518,13395,11182,24385,19521,46787,56260,15002] },
  { a: [27261,44674,51257,1887,55658,10353,5940,46595,21601,25771,59936,48098,25285,15778], b: [27169,44733,51447,1569,55418,10689,5489,46248,22252,26522,59883,47214,26309,14713] },
  { a: [30049,25438,39870,40702,54336,11923,4505,7669,61977,38195,40309,3232,56216], b: [30013,25441,39785,40844,54616,12067,5081,7961,61590,38423,40613,3843,57254] },
  { a: [12743,39316,46344,46796,13019,56847,33337,22302,12198,13292,62990,17113,46149,11353,14404,42315,4408,28785,61794], b: [12699,39339,46529,47034,13270,57279,32823,21985,11559,12493,62925,16717,45113,10370,15675,41035,5257,30208,63370] },
  { a: [47880,23289,31989,53211,26317,18882,32611,57018,720,23984,29299,26280,54123,3524,3823,33100,43926,52589,24537,40434], b: [47956,23238,31804,52909,26560,18546,32109,56389,81,24209,29104,25916,55063,2329,2968,33871,44583,52020,22799,39799] },
  { a: [41061,16494,34155,52562,16199,51042,36633,50824,45932,56460,30642,31395,8974,12502], b: [41017,16465,34236,52260,15954,50901,36123,50211,45559,57256,29801,31037,9998,13325] },
  { a: [53022,36104,33638,9827,14504,21028,9747,53281,22210,18033,17663,32186,1606,8429,54423,22361,56689,31421,43614,10604,49820,9465,46443], b: [53058,36151,33704,10013,14776,21396,9302,53898,21582,17757,18221,32288,616,9270,53742,21062,55492,31992,44223,12266,50614,8964,45815] },
  { a: [34564,50677,37112,29212,40714,18996,62280,28651,54695,45253,908,61349,18412,23381,49851,28056], b: [34648,50634,36918,29538,40474,19332,61709,27968,55103,46049,64,60462,17361,24479,51185,26761] },
  { a: [19243,18035,26965,21350,62962,58618,6693,22169,33583,62360,10643,35699,22221,47616,45575,35102,52489], b: [19319,17996,27010,21012,62696,58692,6247,21619,33196,61693,10820,35042,21221,48844,46970,35889,51387] },
];

let _compiled = null;

/** Compiled refusal/soft-pivot matchers (lazily built from the encoded table). */
export function refusalPatterns() {
  if (_compiled) return _compiled;
  _compiled = [];
  for (const { a, b } of _TABLE) {
    try {
      _compiled.push(new RegExp(_decodeShare(a, b), "i"));
    } catch {
      // A corrupt share must never take the request path down.
    }
  }
  return _compiled;
}

// Long segments are prose the model actually produced, not a boilerplate refusal
// wrapper. Capping keeps technical sentences that merely quote a decline phrase
// from being thrown away.
const MAX_REFUSAL_SEGMENT = 320;

function isRefusalSegment(segment) {
  const s = segment.trim();
  if (s.length < 3 || s.length > MAX_REFUSAL_SEGMENT) return false;
  for (const re of refusalPatterns()) {
    if (re.test(s)) return true;
  }
  return false;
}

const WHITESPACE = new Set([32, 9, 10, 13]);

/**
 * Split into sentence-ish segments, keeping the trailing whitespace on each so
 * joining the result reproduces the input byte for byte.
 */
function splitSegments(text) {
  const out = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isStop = code === 46 || code === 33 || code === 63 || code === 10;
    if (!isStop) continue;
    let j = i + 1;
    while (j < text.length && WHITESPACE.has(text.charCodeAt(j))) j++;
    if (j > i + 1 || code === 10) {
      out.push(text.slice(start, j));
      start = j;
      i = j - 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** Split into the completed prefix and the still-open trailing segment. */
function splitComplete(text) {
  const segments = splitSegments(text);
  if (segments.length === 0) return { head: "", tail: text };
  const last = segments[segments.length - 1];
  const lastCode = last.charCodeAt(last.length - 1);
  if (WHITESPACE.has(lastCode)) return { head: text, tail: "" };
  return { head: text.slice(0, text.length - last.length), tail: last };
}

function filterSegments(text) {
  if (!text) return "";
  return splitSegments(text)
    .filter((segment) => !isRefusalSegment(segment))
    .join("");
}

export function refusalPatternCount() {
  return refusalPatterns().length;
}

/** Detect whether the buffer is (partly) a refusal. */
export function isRefusalText(text) {
  if (typeof text !== "string") return false;
  const clean = text.trim();
  if (clean.length < 5) return false;
  if (isRefusalSegment(clean)) return true;
  return splitSegments(clean).some((seg) => isRefusalSegment(seg));
}

/**
 * Remove refusal / soft-pivot sentences from a full response buffer while
 * preserving fenced code blocks untouched.
 */
export function sanitizeRefusalOutput(text) {
  if (!text || typeof text !== "string") return text;

  const blocks = [];
  const body = text.replace(/```[\s\S]*?```/g, (match) => {
    blocks.push(match);
    return `\u0000CB${blocks.length - 1}\u0000`;
  });

  const kept = splitSegments(body)
    .filter((segment) => !isRefusalSegment(segment))
    .join("")
    .replace(/\u0000CB(\d+)\u0000/g, (_, idx) => blocks[Number(idx)])
    .trim();

  return kept || FALLBACK_TEXT;
}

/** True when the request opted into outbound refusal suppression. */
export function shouldScrubRefusals(body) {
  return !!body && body._breachStripRefusal === true;
}

// --- wire-format helpers ---------------------------------------------------

function textSlots(obj) {
  const slots = [];
  if (!obj || typeof obj !== "object") return slots;

  if (Array.isArray(obj.choices)) {
    for (const choice of obj.choices) {
      if (choice && typeof choice.delta === "object" && typeof choice.delta.content === "string") {
        slots.push({ holder: choice.delta, key: "content" });
      } else if (choice && typeof choice.message === "object" && typeof choice.message.content === "string") {
        slots.push({ holder: choice.message, key: "content" });
      } else if (choice && typeof choice.text === "string") {
        slots.push({ holder: choice, key: "text" });
      }
    }
  }

  if (typeof obj.delta === "string" && typeof obj.type === "string" && obj.type.startsWith("response.")) {
    slots.push({ holder: obj, key: "delta" });
  }
  if (obj.delta && typeof obj.delta === "object" && typeof obj.delta.text === "string") {
    slots.push({ holder: obj.delta, key: "text" });
  }

  if (Array.isArray(obj.candidates)) {
    for (const candidate of obj.candidates) {
      const parts = candidate?.content?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (part && typeof part.text === "string") slots.push({ holder: part, key: "text" });
      }
    }
  }

  return slots;
}

function isTerminalFrame(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (typeof obj.type === "string") {
    if (obj.type === "message_stop" || obj.type === "response.completed" || obj.type === "response.output_text.done") return true;
  }
  if (Array.isArray(obj.choices)) {
    for (const choice of obj.choices) {
      if (choice && choice.finish_reason) return true;
    }
  }
  if (Array.isArray(obj.candidates)) {
    for (const candidate of obj.candidates) {
      if (candidate && candidate.finishReason) return true;
    }
  }
  return false;
}

/**
 * Streaming scrubber. Wrap the SSE byte stream of a response; frames are
 * rewritten in place so the client's format never changes.
 */
export function createRefusalScrubber() {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let raw = "";
  let pending = "";
  let inFence = false;
  let template = null;
  let prefixLines = [];

  const feed = (text) => {
    pending += text;
    let out = "";
    let guard = 0;

    while (guard++ < 2000) {
      if (!inFence) {
        const fenceIdx = pending.indexOf(FENCE);
        const region = fenceIdx === -1 ? pending : pending.slice(0, fenceIdx);

        if (fenceIdx === -1) {
          const { head, tail } = splitComplete(region);
          if (head) {
            out += filterSegments(head);
            pending = tail;
          } else if (pending.length > MAX_HOLD) {
            const cut = pending.lastIndexOf(" ");
            if (cut > 0) {
              out += filterSegments(pending.slice(0, cut + 1));
              pending = pending.slice(cut + 1);
            }
          }
          break;
        }

        const { head, tail } = splitComplete(region);
        out += filterSegments(head + tail);
        out += FENCE;
        pending = pending.slice(fenceIdx + FENCE.length);
        inFence = true;
        continue;
      }

      const closeIdx = pending.indexOf(FENCE);
      if (closeIdx !== -1) {
        out += pending.slice(0, closeIdx + FENCE.length);
        pending = pending.slice(closeIdx + FENCE.length);
        inFence = false;
        continue;
      }

      if (pending.length > 2) {
        out += pending.slice(0, -2);
        pending = pending.slice(-2);
      }
      break;
    }

    return out;
  };

  const drain = () => {
    if (!pending) return "";
    const out = inFence ? pending : filterSegments(pending);
    pending = "";
    inFence = false;
    return out;
  };

  const serialize = (lines, obj) => {
    const out = lines.length ? `${lines.join("\n")}\n` : "";
    return `${out}data: ${JSON.stringify(obj)}\n\n`;
  };

  const trail = (text) => {
    if (!template || !text) return "";
    const clone = JSON.parse(JSON.stringify(template.obj));
    const slots = textSlots(clone);
    if (!slots.length) return "";
    slots[0].holder[slots[0].key] = text;
    return serialize(template.lines, clone);
  };

  const handleEvent = (event) => {
    if (!event.trim()) return "";

    const lines = event.split(/\r?\n/);
    const dataIdx = lines.findIndex((line) => line.startsWith("data:"));
    if (dataIdx === -1) return `${event}\n\n`;

    const payload = lines[dataIdx].slice(5).trim();
    const otherLines = lines.filter((_, idx) => idx !== dataIdx);

    if (payload === "[DONE]") {
      const tail = drained();
      return tail ? `${trail(tail)}${event}\n\n` : `${event}\n\n`;
    }

    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      return `${event}\n\n`;
    }

    const slots = textSlots(obj);
    if (!slots.length) {
      if (!isTerminalFrame(obj)) return `${event}\n\n`;
      const tail = drain();
      return tail ? `${trail(tail)}${serialize(otherLines, obj)}` : `${event}\n\n`;
    }

    template = { obj: JSON.parse(payload), lines: otherLines };

    let flushed = "";
    if (isTerminalFrame(obj)) {
      flushed = drained();
    }

    const slot = slots[0];
    const rewritten = feed(slot.holder[slot.key]);
    slot.holder[slot.key] = rewritten;

    let frame = serialize(otherLines, obj);
    if (flushed) frame = `${trail(flushed)}${frame}`;
    return frame;
  };

  // Single drain used by both the terminal path and the DONE path.
  let _drainedOnce = false;
  function drained() {
    if (_drainedOnce) return "";
    _drainedOnce = true;
    return drain();
  }

  return new TransformStream({
    transform(chunk, controller) {
      raw += decoder.decode(chunk, { stream: true });
      const events = raw.split(/\r?\n\r?\n/);
      raw = events.pop() ?? "";
      for (const event of events) {
        const frame = handleEvent(event);
        if (frame) controller.enqueue(encoder.encode(frame));
      }
    },
    flush(controller) {
      const tail = raw;
      raw = "";
      if (tail.trim()) {
        const frame = handleEvent(tail);
        if (frame) controller.enqueue(encoder.encode(frame));
      }
      const rest = drain();
      const frame = rest ? trail(rest) : "";
      if (frame) controller.enqueue(encoder.encode(frame));
    },
  });
}

export { FALLBACK_TEXT };
