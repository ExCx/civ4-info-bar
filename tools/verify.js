#!/usr/bin/env node
'use strict';

/**
 * Offline verification for the asset pipeline. No Civ IV install required.
 *
 *   node tools/verify.js          synthetic archives/XML/DDS fixtures
 *   node tools/verify.js --live   additionally validate the generated assets
 *
 * The synthetic fixtures are built in a temp directory so the checks exercise
 * the same code paths the real pipeline uses: FPK indexing, DDS decoding,
 * button-spec parsing, layered XML mapping and WebP encoding.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const { FpkArchive, AssetResolver, normalizeName } = require('./lib/fpk');
const { decodeDds, color565 } = require('./lib/dds');
const { parseButtonSpec, normalizeArtPath } = require('./lib/button');
const { buildMappings, collectByTag, detectKind } = require('./lib/xml-map');
const { writeFallbacks, GLYPHS } = require('./lib/fallbacks');
const { encodeAsset, CATEGORIES, ATLAS_CELL } = require('./build-assets');

const REPO = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(REPO, 'frontend', 'assets');

let checks = 0;

function assert(condition, message) {
  checks += 1;
  if (!condition) throw new Error(message);
}

function equal(actual, expected, label) {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
}

function tmpRoot() {
  const base = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  return fs.mkdtempSync(path.join(base, 'civ4-assets-verify-'));
}

/* -------------------------------------------------------------------------- */
/* DDS fixtures                                                               */
/* -------------------------------------------------------------------------- */

const DDS_MAGIC = 0x20534444;
const DDSD_CAPS = 0x1;
const DDSD_HEIGHT = 0x2;
const DDSD_WIDTH = 0x4;
const DDSD_PIXELFORMAT = 0x1000;
const DDSD_LINEARSIZE = 0x80000;
const DDPF_ALPHAPIXELS = 0x1;
const DDPF_FOURCC = 0x4;
const DDPF_RGB = 0x40;

function fourCC(text) {
  return Buffer.from(text, 'ascii').readUInt32LE(0);
}

/** Build a minimal 128-byte-header DDS around the supplied pixel data. */
function makeDds(options) {
  const header = Buffer.alloc(128);
  header.writeUInt32LE(DDS_MAGIC, 0);
  header.writeUInt32LE(124, 4);
  header.writeUInt32LE(
    DDSD_CAPS | DDSD_HEIGHT | DDSD_WIDTH | DDSD_PIXELFORMAT | DDSD_LINEARSIZE,
    8
  );
  header.writeUInt32LE(options.height, 12);
  header.writeUInt32LE(options.width, 16);
  // DDS stores the row pitch for uncompressed data and the total size for
  // block-compressed data in the same field.
  header.writeUInt32LE(
    options.pitch !== undefined
      ? options.pitch
      : options.fourCC
        ? options.data.length
        : options.width * ((options.bitCount || 32) / 8),
    20
  );
  header.writeUInt32LE(0, 24); // depth
  header.writeUInt32LE(0, 28); // mipmaps

  header.writeUInt32LE(32, 76); // pixel format size
  const flags = options.fourCC
    ? DDPF_FOURCC
    : DDPF_RGB | (options.alphaMask ? DDPF_ALPHAPIXELS : 0);
  header.writeUInt32LE(flags, 80);
  header.writeUInt32LE(options.fourCC ? fourCC(options.fourCC) : 0, 84);
  header.writeUInt32LE(options.bitCount || 0, 88);
  header.writeUInt32LE(options.rMask || 0, 92);
  header.writeUInt32LE(options.gMask || 0, 96);
  header.writeUInt32LE(options.bMask || 0, 100);
  header.writeUInt32LE(options.alphaMask || 0, 104);
  header.writeUInt32LE(0x1000, 108); // DDSCAPS_TEXTURE

  return Buffer.concat([header, options.data]);
}

function dxtColorBlock(colors, indices) {
  const block = Buffer.alloc(8);
  block.writeUInt16LE(colors[0], 0);
  block.writeUInt16LE(colors[1], 2);
  block.writeUInt32LE(indices, 4);
  return block;
}

function pixelAt(decoded, x, y) {
  const at = (y * decoded.width + x) * 4;
  return [
    decoded.data[at],
    decoded.data[at + 1],
    decoded.data[at + 2],
    decoded.data[at + 3],
  ];
}

const RED_565 = 0xf800;
const BLUE_565 = 0x001f;

function testDdsDecoder() {
  // color565 expands 5/6/5 bits to full 8-bit range.
  equal(color565(RED_565), [255, 0, 0], 'color565 red');
  equal(color565(BLUE_565), [0, 0, 255], 'color565 blue');

  // DXT1: opaque block, every pixel = colour0.
  const dxt1 = decodeDds(
    makeDds({ width: 4, height: 4, fourCC: 'DXT1', data: dxtColorBlock([RED_565, BLUE_565], 0) })
  );
  equal(dxt1.format, 'DXT1', 'DXT1 format tag');
  equal(pixelAt(dxt1, 0, 0), [255, 0, 0, 255], 'DXT1 pixel (0,0)');
  equal(pixelAt(dxt1, 3, 3), [255, 0, 0, 255], 'DXT1 pixel (3,3)');

  // DXT1 transparent mode (c0 <= c1, index 3 => alpha 0).
  const transparent = decodeDds(
    makeDds({ width: 4, height: 4, fourCC: 'DXT1', data: dxtColorBlock([BLUE_565, RED_565], 0xffffffff) })
  );
  equal(pixelAt(transparent, 0, 0)[3], 0, 'DXT1 index 3 is transparent');

  // DXT5: explicit alpha block, colour block reuses the DXT1 decoder.
  const dxt5Block = Buffer.alloc(16);
  dxt5Block.writeUInt8(255, 0);
  dxt5Block.writeUInt8(0, 1);
  dxt5Block.fill(0x00, 2, 8); // all alpha indices 0 => alpha 255
  dxtColorBlock([RED_565, BLUE_565], 0).copy(dxt5Block, 8);
  const dxt5 = decodeDds(
    makeDds({ width: 4, height: 4, fourCC: 'DXT5', data: dxt5Block })
  );
  equal(pixelAt(dxt5, 2, 1), [255, 0, 0, 255], 'DXT5 pixel uses colour + alpha');

  // BC4 (ATI1): single channel expanded to grey.
  const bc4Block = Buffer.alloc(8);
  bc4Block.writeUInt8(255, 0);
  bc4Block.writeUInt8(0, 1);
  const bc4 = decodeDds(makeDds({ width: 4, height: 4, fourCC: 'ATI1', data: bc4Block }));
  equal(pixelAt(bc4, 0, 0), [255, 255, 255, 255], 'BC4 white');
  bc4Block.writeUInt8(0, 0);
  bc4Block.writeUInt8(255, 1);
  const bc4Dark = decodeDds(makeDds({ width: 4, height: 4, fourCC: 'ATI1', data: bc4Block }));
  equal(pixelAt(bc4Dark, 0, 0), [0, 0, 0, 255], 'BC4 black');

  // Uncompressed BGRA32 via channel masks.
  const rgba = Buffer.from([
    0x00, 0x00, 0xff, 0xff, // BGRA red   (255,0,0,255)
    0xff, 0x00, 0x00, 0x80, // BGRA blue  (0,0,255,128)
    0x00, 0xff, 0x00, 0xff, // BGRA green
    0xff, 0xff, 0xff, 0x00, // BGRA white, transparent
  ]);
  const plain = decodeDds(
    makeDds({
      width: 2,
      height: 2,
      data: rgba,
      bitCount: 32,
      rMask: 0x00ff0000,
      gMask: 0x0000ff00,
      bMask: 0x000000ff,
      alphaMask: 0xff000000,
    })
  );
  equal(plain.format, 'RGBA32', 'uncompressed format tag');
  equal(pixelAt(plain, 0, 0), [255, 0, 0, 255], 'uncompressed red');
  equal(pixelAt(plain, 1, 0), [0, 0, 255, 128], 'uncompressed blue + alpha');
  equal(pixelAt(plain, 0, 1), [0, 255, 0, 255], 'uncompressed green');

  // Error boundaries: garbage input must throw, never return bad pixels.
  let threw = false;
  try {
    decodeDds(Buffer.from('not a dds file at all, definitely not'));
  } catch (error) {
    threw = true;
  }
  assert(threw, 'decoding non-DDS data should throw');

  threw = false;
  try {
    decodeDds(
      makeDds({ width: 4, height: 4, fourCC: 'DXT1', data: Buffer.alloc(8) }).subarray(0, 132)
    );
  } catch (error) {
    threw = true;
  }
  assert(threw, 'truncated DXT payload should throw');

  console.log('  OK: DDS decoder (DXT1/DXT5/BC4/uncompressed + error boundaries)');
}

/* -------------------------------------------------------------------------- */
/* Button spec parsing                                                        */
/* -------------------------------------------------------------------------- */

function testButtonSpec() {
  equal(
    parseButtonSpec('Art/Interface/Buttons/Religions/Jewish.dds'),
    {
      raw: 'Art/Interface/Buttons/Religions/Jewish.dds',
      standalone: 'Art/Interface/Buttons/Religions/Jewish.dds',
      atlas: null,
      col: 1,
      row: 1,
    },
    'standalone button spec'
  );

  const atlased = parseButtonSpec(
    ',Art/Interface/Buttons/Civics/Despotism.dds,Art/Interface/Buttons/Civics_Atlas.dds,5,1'
  );
  equal(atlased.standalone, 'Art/Interface/Buttons/Civics/Despotism.dds', 'atlas standalone fallback');
  equal(atlased.atlas, 'Art/Interface/Buttons/Civics_Atlas.dds', 'atlas path');
  equal([atlased.col, atlased.row], [5, 1], 'atlas 1-indexed cell');

  // Atlas-only specs (no standalone path before the atlas) must still work.
  const atlasOnly = parseButtonSpec(',Art/Interface/Buttons/Atlas.dds,3,7');
  equal(atlasOnly.atlas, 'Art/Interface/Buttons/Atlas.dds', 'atlas-only path');
  equal(atlasOnly.standalone, null, 'atlas-only has no standalone');
  equal([atlasOnly.col, atlasOnly.row], [3, 7], 'atlas-only cell');

  equal(parseButtonSpec(''), null, 'empty button spec');
  equal(parseButtonSpec(null), null, 'null button spec');
  equal(normalizeArtPath('\\Art\\Interface\\Buttons\\X.dds '), 'Art/Interface/Buttons/X.dds', 'path normalization');

  console.log('  OK: button specs (standalone, atlas, 1-indexed cells)');
}

/* -------------------------------------------------------------------------- */
/* FPK fixtures                                                               */
/* -------------------------------------------------------------------------- */

/** Encode a synthetic FPK v4 archive (names stored as byte-1, 4-byte padded). */
function buildFpk(entries) {
  const indexed = entries.map((entry) => {
    const name = normalizeName(entry.name);
    const padded = Math.ceil(name.length / 4) * 4;
    const nameBuffer = Buffer.alloc(padded);
    // The real format stores each name byte incremented by one.
    for (let i = 0; i < name.length; i += 1) nameBuffer[i] = (name.charCodeAt(i) + 1) & 0xff;
    return { nameLength: name.length, padded, nameBuffer, data: entry.data };
  });

  const headerSize =
    13 + indexed.reduce((total, item) => total + 4 + item.padded + 16, 0);

  const head = Buffer.alloc(13);
  head.writeUInt32LE(4, 0);
  head.write('FPK_', 4, 'ascii');
  head.writeUInt8(1, 8);
  head.writeUInt32LE(indexed.length, 9);

  const parts = [head];
  let payloadOffset = 0;
  for (const item of indexed) {
    const nameLength = Buffer.alloc(4);
    nameLength.writeUInt32LE(item.nameLength, 0);

    const meta = Buffer.alloc(16);
    meta.writeUInt32LE(0, 0); // checksum
    meta.writeUInt32LE(0, 4); // tag
    meta.writeUInt32LE(item.data.length, 8);
    meta.writeUInt32LE(headerSize + payloadOffset, 12);

    parts.push(nameLength, item.nameBuffer, meta);
    payloadOffset += item.data.length;
  }

  return Buffer.concat([...parts, ...indexed.map((item) => item.data)]);
}

function testFpk(work) {
  const dir = path.join(work, 'fpk-tier');
  fs.mkdirSync(dir, { recursive: true });

  const dds = makeDds({
    width: 4,
    height: 4,
    fourCC: 'DXT1',
    data: dxtColorBlock([RED_565, BLUE_565], 0),
  });
  const archiveFile = path.join(dir, 'Art0.FPK');
  fs.writeFileSync(
    archiveFile,
    buildFpk([
      { name: 'art\\interface\\buttons\\from_fpk.dds', data: dds },
      { name: 'Art/Interface/Buttons/UPPER.dds', data: Buffer.from([1, 2, 3]) },
    ])
  );

  const archive = FpkArchive.open(archiveFile);
  equal(archive.entries.size, 2, 'FPK entry count');
  assert(archive.has('Art/Interface/Buttons/From_FPK.dds'), 'FPK lookup ignores case and separators');
  const read = archive.read('art/interface/buttons/from_fpk.dds');
  assert(read && read.length === dds.length, 'FPK read returns the full payload');
  assert(read.equals(dds), 'FPK read returns the exact bytes');
  equal(archive.read('art/interface/buttons/missing.dds'), null, 'missing FPK entry returns null');
  archive.close();

  // Layered resolution: loose file in the high tier beats the FPK in the low tier.
  const looseDir = path.join(work, 'loose-tier');
  fs.mkdirSync(path.join(looseDir, 'Art', 'Interface', 'Buttons'), { recursive: true });
  fs.writeFileSync(
    path.join(looseDir, 'Art', 'Interface', 'Buttons', 'Loose.DDS'),
    Buffer.from('loose-bytes')
  );

  const resolver = new AssetResolver([
    { id: 'high', dir: looseDir },
    { id: 'low', dir },
  ]);
  resolver.openArchives();

  const loose = resolver.resolve('Art/Interface/Buttons/Loose.DDS');
  assert(loose && loose.kind === 'loose', 'loose file should win over the FPK');
  assert(loose.tier === 'high', 'loose file should come from the high tier');
  assert(resolver.read(loose).toString() === 'loose-bytes', 'loose file bytes');

  const fromFpk = resolver.resolve('art/interface/buttons/from_fpk.dds');
  assert(fromFpk && fromFpk.kind === 'fpk', 'source found in the FPK should resolve');
  equal(fromFpk.tier, 'low', 'FPK source tier');

  equal(resolver.resolve('art/interface/buttons/nope.dds'), null, 'unknown path resolves to null');
  resolver.close();

  fs.writeFileSync(path.join(dir, 'broken.FPK'), Buffer.from('definitely not an fpk'));
  const tolerant = new AssetResolver([{ id: 'low', dir }]);
  let warned = 0;
  tolerant.openArchives(() => { warned += 1; });
  assert(warned >= 1, 'unreadable archives should warn instead of throwing');
  equal(tolerant.archives.size, 1, 'only the valid archive is indexed');
  tolerant.close();

  console.log('  OK: FPK index/read, tier priority and corrupt-archive tolerance');
}

/* -------------------------------------------------------------------------- */
/* XML mapping fixtures                                                       */
/* -------------------------------------------------------------------------- */

function writeXml(work, tierName, relative, body) {
  const file = path.join(work, tierName, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '<?xml version="1.0"?>\n' + body);
  return file;
}

function xmlDoc(root, inner) {
  return `<${root} xmlns="x-schema:CIV4Schema.xml">\n${inner}\n</${root}>\n`;
}

function buildXmlFixtures(work) {
  const low = path.join(work, 'tier-low');
  const high = path.join(work, 'tier-high');

  writeXml(
    work,
    'tier-low',
    'XML/Civilizations/CIV4LeaderHeadInfos.xml',
    xmlDoc(
      'Civ4LeaderHeadInfos',
      `<LeaderHeadInfos>
        <LeaderHeadInfo>
          <Type>LEADER_TEST</Type>
          <ArtDefineTag>ART_DEF_LEADER_TEST</ArtDefineTag>
        </LeaderHeadInfo>
      </LeaderHeadInfos>`
    )
  );

  writeXml(
    work,
    'tier-low',
    'XML/Art/CIV4ArtDefines_Leaderhead.xml',
    xmlDoc(
      'Civ4ArtDefines',
      `<LeaderheadArtInfos>
        <LeaderheadArtInfo>
          <Type>ART_DEF_LEADER_TEST</Type>
          <Button>,Art/Interface/Buttons/TestLeader.dds,Art/Interface/Buttons/Leader_Atlas.dds,2,3</Button>
        </LeaderheadArtInfo>
      </LeaderheadArtInfos>`
    )
  );

  // Units carry their art define on the first UnitMeshGroup.
  writeXml(
    work,
    'tier-low',
    'XML/Units/CIV4UnitInfos.xml',
    xmlDoc(
      'Civ4UnitInfos',
      `<UnitInfos>
        <UnitInfo>
          <Type>UNIT_TEST</Type>
          <UnitMeshGroups>
            <UnitMeshGroup>
              <EarlyArtDefineTag>ART_DEF_UNIT_TEST</EarlyArtDefineTag>
            </UnitMeshGroup>
          </UnitMeshGroups>
        </UnitInfo>
        <UnitInfo>
          <Type>UNIT_NO_ART</Type>
        </UnitInfo>
      </UnitInfos>`
    )
  );

  writeXml(
    work,
    'tier-low',
    'XML/Art/CIV4ArtDefines_Unit.xml',
    xmlDoc(
      'Civ4ArtDefines',
      `<UnitArtInfos>
        <UnitArtInfo>
          <Type>ART_DEF_UNIT_TEST</Type>
          <Button>,Art/Interface/Buttons/TestUnit.dds,Art/Interface/Buttons/Unit_Atlas.dds,4,2</Button>
        </UnitArtInfo>
      </UnitArtInfos>`
    )
  );

  writeXml(
    work,
    'tier-low',
    'XML/Buildings/CIV4BuildingInfos.xml',
    xmlDoc(
      'Civ4BuildingInfos',
      `<BuildingInfos>
        <BuildingInfo>
          <Type>BUILDING_TEST</Type>
          <ArtDefineTag>ART_DEF_BUILDING_TEST</ArtDefineTag>
        </BuildingInfo>
      </BuildingInfos>`
    )
  );

  writeXml(
    work,
    'tier-low',
    'XML/Art/CIV4ArtDefines_Building.xml',
    xmlDoc(
      'Civ4ArtDefines',
      `<BuildingArtInfos>
        <BuildingArtInfo>
          <Type>ART_DEF_BUILDING_TEST</Type>
          <Button>Art/Interface/Buttons/Building/Test.dds</Button>
        </BuildingArtInfo>
      </BuildingArtInfos>`
    )
  );

  writeXml(
    work,
    'tier-low',
    'XML/GameInfo/CIV4CivicInfos.xml',
    xmlDoc(
      'Civ4CivicInfos',
      `<CivicInfos>
        <CivicInfo>
          <Type>CIVIC_TEST</Type>
          <Button>Art/Interface/Buttons/Civics/Test_Low.dds</Button>
        </CivicInfo>
        <CivicInfo>
          <Type>CIVIC_ONLY_LOW</Type>
          <Button>Art/Interface/Buttons/Civics/OnlyLow.dds</Button>
        </CivicInfo>
      </CivicInfos>`
    )
  );

  writeXml(
    work,
    'tier-low',
    'XML/GameInfo/CIV4ReligionInfo.xml',
    xmlDoc(
      'Civ4ReligionInfo',
      `<ReligionInfos>
        <ReligionInfo>
          <Type>RELIGION_TEST</Type>
          <Button>Art/Interface/Buttons/Religions/Test.dds</Button>
        </ReligionInfo>
      </ReligionInfos>`
    )
  );

  writeXml(
    work,
    'tier-low',
    'XML/Technologies/CIV4TechInfos.xml',
    xmlDoc(
      'Civ4TechInfos',
      `<TechInfos>
        <TechInfo>
          <Type>TECH_TEST</Type>
          <Button>,Art/Interface/Buttons/Techs/Test.dds,Art/Interface/Buttons/Tech_Atlas.dds,1,1</Button>
        </TechInfo>
      </TechInfos>`
    )
  );

  // Higher tier overrides one civic button only.
  writeXml(
    work,
    'tier-high',
    'XML/GameInfo/CIV4CivicInfos.xml',
    xmlDoc(
      'Civ4CivicInfos',
      `<CivicInfos>
        <CivicInfo>
          <Type>CIVIC_TEST</Type>
          <Button>Art/Interface/Buttons/Civics/Test_High.dds</Button>
        </CivicInfo>
      </CivicInfos>`
    )
  );

  return { low, high };
}

function testXmlMapping(work) {
  const { low, high } = buildXmlFixtures(work);
  const tiers = [
    { id: 'high', label: 'High', dir: high },
    { id: 'low', label: 'Low', dir: low },
  ];

  equal(detectKind(path.join(low, 'XML/Art/CIV4ArtDefines_Unit.xml')), 'artUnit', 'detect unit art file');
  equal(detectKind(path.join(low, 'XML/Art/CIV4ArtDefines_Building.xml')), 'artBuilding', 'detect building art file');
  equal(detectKind(path.join(low, 'XML/Units/CIV4UnitInfos.xml')), 'unitInfos', 'detect unit infos file');

  const mappings = buildMappings({ tiers });
  equal(mappings.counts.leaders, 1, 'leader count');
  equal(mappings.counts.units, 2, 'unit count');
  equal(mappings.counts.buildings, 1, 'building count');
  equal(mappings.counts.civics, 2, 'civic count');
  equal(mappings.counts.religions, 1, 'religion count');
  equal(mappings.counts.tech, 1, 'tech count');

  const leader = mappings.categories.leaders.get('leader_test');
  equal(leader.artDefine, 'ART_DEF_LEADER_TEST', 'leader art define');
  equal([leader.spec.col, leader.spec.row], [2, 3], 'leader atlas cell');

  const unit = mappings.categories.units.get('unit_test');
  equal(unit.artDefine, 'ART_DEF_UNIT_TEST', 'unit art define via UnitMeshGroup');
  equal(unit.spec.atlas, 'Art/Interface/Buttons/Unit_Atlas.dds', 'unit atlas path');

  const unitNoArt = mappings.categories.units.get('unit_no_art');
  equal(unitNoArt.artDefine, 'ART_DEF_UNIT_NO_ART', 'unit art define convention fallback');
  equal(unitNoArt.spec, null, 'unit without art has no spec');
  assert(
    mappings.missingArtDefine.units.includes('ART_DEF_UNIT_NO_ART'),
    'missing art defines are reported'
  );

  const building = mappings.categories.buildings.get('building_test');
  equal(building.artDefine, 'ART_DEF_BUILDING_TEST', 'building art define');
  equal(building.button, 'Art/Interface/Buttons/Building/Test.dds', 'building button');

  // Layering: the high tier overrides CIVIC_TEST, but the low-tier-only civic survives.
  const overridden = mappings.categories.civics.get('civic_test');
  equal(overridden.button, 'Art/Interface/Buttons/Civics/Test_High.dds', 'high tier civic override');
  const kept = mappings.categories.civics.get('civic_only_low');
  equal(kept.button, 'Art/Interface/Buttons/Civics/OnlyLow.dds', 'low tier civic retained');

  assert(mappings.warnings.length === 0, 'unexpected XML warnings: ' + mappings.warnings.join('; '));
  assert(collectByTag({ a: { UnitMeshGroup: [{ EarlyArtDefineTag: 'X' }] } }, 'UnitMeshGroup').length === 1, 'collectByTag');

  console.log('  OK: XML mapping (ArtDefineTag, UnitMeshGroup, tier overrides, conventions)');
  return tiers;
}

/* -------------------------------------------------------------------------- */
/* End-to-end encode + fallbacks                                              */
/* -------------------------------------------------------------------------- */

function writeFixtureDds(tierDir, relative, tiled) {
  const file = path.join(tierDir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A solid red 4x4 DXT1 block is enough to prove the encode path.
  const dds = makeDds({
    width: tiled ? tiled.width : 4,
    height: tiled ? tiled.height : 4,
    fourCC: 'DXT1',
    data: Buffer.alloc((Math.ceil((tiled ? tiled.width : 4) / 4) * Math.ceil((tiled ? tiled.height : 4) / 4)) * 8).fill(0),
  });
  // Fill colour blocks with red/RED_565 and blue/BLUE_565 so extraction is visible.
  const blocks = dds.length - 128;
  for (let at = 128; at < 128 + blocks; at += 8) {
    dds.writeUInt16LE(RED_565, at);
    dds.writeUInt16LE(BLUE_565, at + 2);
    dds.writeUInt32LE(0, at + 4);
  }
  fs.writeFileSync(file, dds);
}

async function testEncoding(work, tiers) {
  writeFixtureDds(path.join(work, 'tier-low'), 'Art/Interface/Buttons/Civics/Test_High.dds');
  writeFixtureDds(path.join(work, 'tier-low'), 'Art/Interface/Buttons/Leader_Atlas.dds', {
    width: 128,
    height: 256,
  });

  const mappings = buildMappings({ tiers });
  const resolver = new AssetResolver(tiers);
  resolver.openArchives();

  // Standalone civic icon: 64x64 output from a 4x4 source.
  const civicEncoded = await encodeAsset(
    sharp,
    resolver,
    mappings.categories.civics.get('civic_test'),
    'civics',
    CATEGORIES.civics.size
  );
  equal(civicEncoded.via, 'standalone', 'civic encoded from the standalone DDS');
  const civicMeta = await sharp(civicEncoded.buffer).metadata();
  equal([civicMeta.width, civicMeta.height], [64, 64], 'civic icon is 64x64');
  equal(civicMeta.format, 'webp', 'civic icon is webp');

  // Atlas extraction: cell (2,3) of a 128x256 atlas => 128x128 leader icon.
  const leaderEncoded = await encodeAsset(
    sharp,
    resolver,
    mappings.categories.leaders.get('leader_test'),
    'leaders',
    CATEGORIES.leaders.size
  );
  equal(leaderEncoded.via, 'atlas', 'leader encoded from the atlas');
  const leaderMeta = await sharp(leaderEncoded.buffer).metadata();
  equal([leaderMeta.width, leaderMeta.height], [128, 128], 'leader icon is 128x128');

  // Atlas without the referenced file falls back to the standalone path.
  const fallbackSpec = {
    type: 'CIVIC_FALLBACK',
    button: 'x',
    spec: {
      raw: 'x',
      standalone: 'Art/Interface/Buttons/Civics/Test_High.dds',
      atlas: 'Art/Interface/Buttons/Does_Not_Exist.dds',      col: 1,
      row: 1,
    },
  };
  const fallbackEncoded = await encodeAsset(sharp, resolver, fallbackSpec, 'civics', 64);
  equal(fallbackEncoded.via, 'standalone', 'missing atlas falls back to the standalone DDS');

  // Out-of-range atlas cells must not be silently clamped.
  let threw = false;
  try {
    await encodeAsset(
      sharp,
      resolver,
      {
        type: 'LEADER_TEST',
        spec: {
          raw: 'x',
          standalone: null,
          atlas: 'Art/Interface/Buttons/Leader_Atlas.dds',
          col: 9,
          row: 9,
        },
      },
      'leaders',
      128
    );
  } catch (error) {
    threw = /no cell/.test(error.message);
  }
  assert(threw, 'an out-of-range atlas cell should fail with a clear error');

  resolver.close();

  const fallbackDir = path.join(work, 'fallbacks');
  const written = await writeFallbacks(sharp, fallbackDir, fs, path);
  equal(Object.keys(written).sort(), ['building', 'civic', 'leader', 'religion', 'tech', 'unit'], 'fallback set');
  equal(Object.keys(GLYPHS).length, 6, 'six fallback glyphs');
  for (const [name, file] of Object.entries(written)) {
    const meta = await sharp(path.join(fallbackDir, file)).metadata();
    const expected = name === 'leader' ? 128 : 64;
    equal([meta.width, meta.height], [expected, expected], `fallback ${name} size`);
    equal(meta.format, 'webp', `fallback ${name} format`);
  }

  console.log('  OK: WebP encode (standalone, atlas cell, fallbacks, error paths)');
}

/* -------------------------------------------------------------------------- */
/* Live manifest check (optional)                                             */
/* -------------------------------------------------------------------------- */

async function testLive() {
  const manifestFile = path.join(ASSETS_DIR, 'asset-manifest.json');
  if (!fs.existsSync(manifestFile)) {
    throw new Error('no manifest at ' + manifestFile + ' - run node tools/build-assets.js first');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const keys = Object.keys(manifest.assets || {});
  assert(keys.length > 500, 'manifest only lists ' + keys.length + ' assets');

  for (const category of ['leaders', 'units', 'tech', 'buildings', 'civics', 'religions']) {
    const entry = manifest.counts && manifest.counts[category];
    assert(entry && entry.missing === 0, category + ' has missing assets');
    assert(entry.written + entry.cached > 0, category + ' produced no icons');
  }

  let missingFiles = 0;
  for (const relative of Object.values(manifest.assets)) {
    if (!fs.existsSync(path.join(ASSETS_DIR, relative))) missingFiles += 1;
  }
  equal(missingFiles, 0, 'manifest entries whose .webp file is absent');

  for (const [name, relative] of Object.entries(manifest.fallbacks || {})) {
    assert(fs.existsSync(path.join(ASSETS_DIR, relative)), 'fallback file missing for ' + name);
  }

  // Spot-check real dimensions: leaders 128, icons 64.
  const leader = manifest.assets.leader_ataturk;
  assert(leader, 'leader_ataturk missing from the manifest');
  const leaderMeta = await sharp(path.join(ASSETS_DIR, leader)).metadata();
  equal([leaderMeta.width, leaderMeta.height], [128, 128], 'live leader icon size');

  const civic = manifest.assets.civic_despotism;
  assert(civic, 'civic_despotism missing from the manifest');
  const civicMeta = await sharp(path.join(ASSETS_DIR, civic)).metadata();
  equal([civicMeta.width, civicMeta.height], [64, 64], 'live civic icon size');

  console.log(
    '  OK: live manifest (' + keys.length + ' assets, ' +
      Object.keys(manifest.counts).length + ' categories, 0 missing files)'
  );
}

/* -------------------------------------------------------------------------- */

async function main() {
  const live = process.argv.includes('--live');
  console.log('Verifying the Civ IV asset pipeline' + (live ? ' (synthetic + live)' : ' (synthetic)'));

  const work = tmpRoot();
  try {
    testFpk(work);
    testDdsDecoder();
    testButtonSpec();
    const tiers = testXmlMapping(work);
    await testEncoding(work, tiers);
    if (live) await testLive();
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }

  console.log(`Asset pipeline verification PASSED (${checks} assertions)`);
}

main().catch((error) => {
  console.error('Asset pipeline verification FAILED: ' + error.message);
  if (process.env.DEBUG) console.error(error.stack);
  process.exit(1);
});
