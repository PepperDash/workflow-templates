import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyAgent,
  assemble,
  assembleTypeName,
  assetTypeOf,
  diff,
  findGaps,
  gate,
  idPath,
  labelFor,
  mergeSchemaText,
  resolveSchemaIds,
  schemaNodeAt,
  summarize,
  validateAgentOutput,
  versionOf,
} from './lib.mjs';

const schemaWith = (...names) => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  $defs: {
    propertiesConfig: {
      type: 'object',
      properties: Object.fromEntries(names.map((n) => [n, { $id: `#root/${n}`, type: 'string' }])),
    },
  },
});

const port = (name) => ({ name, label: name, signalType: 'audioVideo', portConnectionType: 'Hdmi' });

const facts = (overrides = {}) => ({
  factory: 'Factory',
  deviceClass: 'Device',
  description: null,
  interfaces: ['IRoutingSinkWithFeedback'],
  schema: schemaWith('host'),
  routingPorts: { inputs: [port('HdmiIn1')], outputs: [], unresolved: [] },
  ...overrides,
});

const formEntry = (schemaId) => ({
  propertyMetadata: {
    properties: { host: { schemaId, formElement: 'SelectInputText', items: { dataset: 'devices' } } },
  },
});

const release = {
  kind: 'plugin',
  packageId: 'PepperDash.Essentials.Plugins.Test',
  label: 'Test',
  tag: 'v1.2.0-beta.1',
  repoUrl: 'https://github.com/PepperDash/epi-test',
  commitSha: 'a'.repeat(40),
  publishedAt: '2026-11-04T12:00:00Z',
  assets: [{ name: 'epi-test.1.2.0-beta.1.cplz', type: 'cplz', size: 10, sha256: 'b'.repeat(64) }],
};

describe('assembleTypeName', () => {
  it('takes schema, interfaces and ports from the code', () => {
    const { entry, sources, gaps } = assembleTypeName(facts(), { interfaces: ['IOld'], schema: schemaWith('old') });
    assert.deepEqual(entry.interfaces, ['IRoutingSinkWithFeedback']);
    assert.ok(entry.schema.$defs.propertiesConfig.properties.host);
    assert.deepEqual(entry.routingPorts, { inputs: [port('HdmiIn1')], outputs: [] });
    assert.deepEqual(sources, {
      schema: 'code',
      descriptions: { code: 0, baseline: 0, missing: ['host'] },
      interfaces: 'code',
      deviceKind: 'interfaces',
      routingPorts: 'code',
    });
    assert.deepEqual(gaps, []);
  });

  it('sets deviceKind from the interfaces, so Add Room lists what implements IEssentialsRoom', () => {
    const kind = (interfaces, baselineKind) =>
      assembleTypeName(facts({ interfaces }), { deviceKind: baselineKind }).entry.deviceKind;
    assert.equal(kind(['IEssentialsRoom', 'IKeyed'], 'device'), 'room');
    assert.equal(kind(['IEssentialsRoomCombiner', 'IEssentialsRoom'], 'room'), 'roomCombiner');
    // A room plugin's other types, and a baseline that called a non-room a room
    assert.equal(kind(['IKeyed'], 'room'), 'device');
    // [] from the code is known: no interfaces, so a device
    assert.equal(kind([], 'room'), 'device');
    // Interfaces unknown: the baseline's value stands
    const unknown = assembleTypeName(facts({ interfaces: null }), { deviceKind: 'room' });
    assert.equal(unknown.entry.deviceKind, 'room');
    assert.equal(unknown.sources.deviceKind, 'baseline');
    assert.equal(assembleTypeName(facts({ interfaces: null }), undefined).entry.deviceKind, undefined);
  });

  it('shows where deviceKind came from in the job summary', () => {
    const { doc, report } = assemble({
      facts: { typeNames: { lobby: facts({ interfaces: ['IEssentialsRoom'] }), panel: facts({ interfaces: null }) } },
      baseline: { typeNames: { panel: { deviceKind: 'device' } } },
      formSidecar: null,
      release,
    });
    const text = summarize({ doc, report, gateResult: { errors: [], warnings: [] }, changes: null, agent: null });
    assert.match(text, /\| `lobby` \|[^\n]*\| room \(interfaces\) \|/);
    assert.match(text, /\| `panel` \|[^\n]*\| device \(baseline\) \|/);
  });

  it('falls back to the baseline, then reports a gap', () => {
    const fromBaseline = assembleTypeName(facts({ schema: null, interfaces: null }), {
      schema: schemaWith('old'),
      interfaces: ['IOld'],
    });
    assert.deepEqual(fromBaseline.entry.interfaces, ['IOld']);
    assert.equal(fromBaseline.sources.schema, 'baseline');

    const empty = assembleTypeName(facts({ schema: null, interfaces: null }), undefined);
    assert.deepEqual(empty.entry.interfaces, []);
    assert.deepEqual(empty.gaps, ['schema', 'interfaces']);
  });

  it("uses the baseline's ports when the code couldn't read them all", () => {
    const baseline = { routingPorts: { inputs: [port('a'), port('b')], outputs: [] } };
    const unresolved = facts({ routingPorts: { inputs: [port('a')], outputs: [], unresolved: ['x.cs:1: new RoutingInputPort(k, ...)'] } });
    assert.equal(assembleTypeName(unresolved, baseline).sources.routingPorts, 'baseline');
    assert.deepEqual(assembleTypeName(unresolved, undefined).gaps, ['routingPorts (1 unresolved)']);

    // Ports added by helper classes: nothing found, nothing unresolved
    const none = facts({ routingPorts: { inputs: [], outputs: [], unresolved: [] } });
    assert.deepEqual(assembleTypeName(none, baseline).entry.routingPorts, baseline.routingPorts);
    assert.equal(assembleTypeName(none, undefined).entry.routingPorts, undefined);
  });

  it('carries UI hints forward and prefers the sidecar for formMetadata', () => {
    const baseline = {
      label: 'Old label',
      controlMethods: { tcpip: { label: 'TCP/IP' } },
      deviceKind: 'device',
      formMetadata: formEntry('#root/host'),
    };
    const { entry, sources } = assembleTypeName(facts({ description: 'From [Description]' }), baseline, formEntry('#root/propertiesConfig/host'));
    assert.equal(entry.label, 'Old label');
    assert.deepEqual(entry.controlMethods, baseline.controlMethods);
    assert.equal(entry.deviceKind, 'device');
    assert.equal(entry.description, 'From [Description]');
    assert.equal(sources.formMetadata, 'sidecar');
    assert.equal(entry.formMetadata.propertyMetadata.properties.host.schemaId, '#root/host');
  });
});

describe('mergeSchemaText', () => {
  const withText = (schema, text) => {
    const copy = structuredClone(schema);
    for (const [name, value] of Object.entries(text)) Object.assign(copy.$defs.propertiesConfig.properties[name], value);
    return copy;
  };

  it("keeps the code's descriptions and fills the rest from the baseline", () => {
    const code = withText(schemaWith('host', 'port', 'extra'), {
      host: { title: 'Host', description: 'From the summary' },
      port: { title: 'Port' },
    });
    const baseline = withText(schemaWith('host', 'Port'), {
      host: { title: 'Host name', description: 'Old text' },
      Port: { title: 'TCP port', description: 'The port to connect to' },
    });
    const { schema, descriptions } = mergeSchemaText(code, baseline);
    const properties = schema.$defs.propertiesConfig.properties;
    assert.deepEqual(properties.host, { $id: '#root/host', type: 'string', title: 'Host name', description: 'From the summary' });
    // Matched without regard to case, as Essentials reads config
    assert.deepEqual(properties.port, { $id: '#root/port', type: 'string', title: 'TCP port', description: 'The port to connect to' });
    assert.deepEqual(descriptions, { code: 1, baseline: 1, missing: ['extra'] });
    // The facts aren't changed
    assert.equal(code.$defs.propertiesConfig.properties.port.description, undefined);
  });

  it('walks nested objects, array items and dictionary values, to any depth', () => {
    const element = (description) => ({ type: 'object', properties: { name: { type: 'string', ...description } } });
    const nested = (description) => ({
      $defs: { propertiesConfig: { properties: {
        monitor: { type: 'object', properties: { timeout: { type: 'integer', ...description } } },
        inputs: { type: 'array', items: element(description) },
        // List<List<T>>, Dictionary<string, T> and Dictionary<string, T[]>
        grid: { type: 'array', items: { type: 'array', items: element(description) } },
        byKey: { type: 'object', additionalProperties: element(description) },
        listsByKey: { type: 'object', additionalProperties: { type: 'array', items: element(description) } },
      } } },
    });
    const { schema, descriptions } = mergeSchemaText(nested({}), nested({ description: 'Old' }));
    const properties = schema.$defs.propertiesConfig.properties;
    assert.equal(properties.monitor.properties.timeout.description, 'Old');
    assert.equal(properties.inputs.items.properties.name.description, 'Old');
    assert.equal(properties.grid.items.items.properties.name.description, 'Old');
    assert.equal(properties.byKey.additionalProperties.properties.name.description, 'Old');
    assert.equal(properties.listsByKey.additionalProperties.items.properties.name.description, 'Old');
    assert.deepEqual(descriptions.missing, ['monitor', 'inputs', 'grid', 'byKey', 'listsByKey']);

    assert.deepEqual(mergeSchemaText(nested({}), undefined).descriptions.missing, [
      'monitor', 'monitor.timeout', 'inputs', 'inputs[].name', 'grid', 'grid[][].name',
      'byKey', 'byKey{}.name', 'listsByKey', 'listsByKey{}[].name',
    ]);
    // additionalProperties: true isn't a schema to walk
    assert.doesNotThrow(() => mergeSchemaText({ $defs: { propertiesConfig: { properties: { x: { type: 'object', additionalProperties: true } } } } }));
  });

  it('lists what has no description in the job summary', () => {
    const { doc, report } = assemble({
      facts: { typeNames: { thing: facts() } },
      baseline: null,
      formSidecar: null,
      release: { kind: 'plugin', packageId: 'P', label: 'P', tag: 'v1.0.0', repoUrl: 'https://github.com/o/r', commitSha: 'a'.repeat(40), publishedAt: '2026-01-01T00:00:00Z', assets: [] },
    });
    const markdown = summarize({ doc, report, gateResult: { errors: [], warnings: [] }, changes: null });
    assert.match(markdown, /\| `thing` \| code \| 0 code, 0 baseline, 1 missing \|/);
    assert.match(markdown, /- `thing`: `host`/);
  });
});

describe('resolveSchemaIds', () => {
  const schema = {
    $defs: {
      propertiesConfig: {
        properties: {
          roomKeys: { $id: '#root/roomKeys', items: { $id: '#root/roomKeys/items' } },
          partitions: {
            $id: '#root/partitions',
            items: { $id: '#root/partitions/items', properties: { deviceKey: { $id: '#root/partitions/items/deviceKey' } } },
          },
        },
      },
    },
  };
  const form = (schemaId) => ({
    propertyMetadata: { properties: { p: { schemaId, formElement: 'SelectInputText', items: { dataset: 'devices' } } } },
  });
  const resolved = (schemaId) => resolveSchemaIds(form(schemaId), schema).formMetadata.propertyMetadata.properties.p.schemaId;

  it('maps the hand-written conventions onto the schema\'s $ids', () => {
    assert.equal(resolved('#root/propertiesConfig/roomKeys'), '#root/roomKeys');
    assert.equal(resolved('#root/properties/roomKeys/items'), '#root/roomKeys/items');
    assert.equal(resolved('#root/propertiesConfig/partitions/deviceKey'), '#root/partitions/items/deviceKey');
  });

  it('leaves a missing or non-string schemaId for the gate instead of throwing', () => {
    const formMetadata = { propertyMetadata: { properties: { a: { formElement: 'TextInput' }, b: { schemaId: 7 } } } };
    const { formMetadata: out, rewrites } = resolveSchemaIds(formMetadata, schema);
    assert.deepEqual(out.propertyMetadata.properties, formMetadata.propertyMetadata.properties);
    assert.deepEqual(rewrites, []);
  });

  it('leaves a schemaId that matches nothing for the gate', () => {
    assert.equal(resolved('#root/propertiesConfig/missing'), '#root/propertiesConfig/missing');
    assert.deepEqual(resolveSchemaIds(form('#root/roomKeys'), schema).rewrites, []);
  });

  it('normalizes paths', () => {
    assert.equal(idPath('#root/propertiesConfig/a/items/b'), '/a/items/b');
    assert.equal(idPath('#root/propertiesConfig/a/items/b', { loose: true }), '/a/b');
    assert.equal(idPath('#root/a/items', { loose: true }), '/a/items');
  });
});

describe('assemble and gate', () => {
  const extracted = {
    minimumEssentialsVersion: '3.0.0',
    essentialsDependencyVersion: '3.0.1-beta.2',
    typeNames: { testDevice: facts() },
  };

  it('produces a document that passes the gate', () => {
    const { doc } = assemble({ facts: extracted, baseline: null, formSidecar: null, release });
    assert.equal(doc.version, '1.2.0-beta.1');
    assert.equal(doc.prerelease, true);
    assert.equal(doc.minimumEssentialsVersion, '3.0.0');
    assert.equal(doc.essentialsDependencyVersion, '3.0.1-beta.2');
    assert.deepEqual(gate({ doc, facts: extracted, formSidecar: null }), { errors: [], warnings: [] });
  });

  it('matches sidecar typeNames case-insensitively, with a warning', () => {
    const formSidecar = { typeNames: { TestDevice: formEntry('#root/host') } };
    const { doc } = assemble({ facts: extracted, baseline: null, formSidecar, release });
    assert.ok(doc.typeNames.testDevice.formMetadata);
    const result = gate({ doc, facts: extracted, formSidecar });
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings[0], /TestDevice is spelt testDevice/);
  });

  it('fails on a sidecar typeName or schemaId that the release lacks', () => {
    const formSidecar = { typeNames: { testDevice: formEntry('#root/gone'), otherDevice: formEntry('#root/host') } };
    const { doc } = assemble({ facts: extracted, baseline: null, formSidecar, release });
    const { errors } = gate({ doc, facts: extracted, formSidecar });
    assert.equal(errors.length, 2);
    assert.match(errors[0], /otherDevice is not a typeName/);
    assert.match(errors[1], /points at #root\/gone/);
  });

  it('fails a document the schema rejects', () => {
    const { doc } = assemble({ facts: extracted, baseline: null, formSidecar: null, release: { ...release, commitSha: 'not-a-sha' } });
    assert.match(gate({ doc, facts: extracted, formSidecar: null }).errors[0], /commitSha/);
  });

  it('reads a hyphen in build metadata as part of a stable version', () => {
    const { doc } = assemble({ facts: extracted, baseline: null, formSidecar: null, release: { ...release, tag: 'v1.2.3+build-main' } });
    assert.equal(doc.version, '1.2.3+build-main');
    assert.equal(doc.prerelease, false);
  });

  it("keeps the baseline's minimum Essentials version when the code shows none", () => {
    const baseline = { minimumEssentialsVersion: '2.0.0', typeNames: {} };
    const unknown = { ...extracted, minimumEssentialsVersion: null };
    assert.equal(assemble({ facts: unknown, baseline, formSidecar: null, release }).doc.minimumEssentialsVersion, '2.0.0');
    assert.equal(assemble({ facts: extracted, baseline, formSidecar: null, release }).doc.minimumEssentialsVersion, '3.0.0');
  });

  it("never takes the Essentials dependency from the baseline", () => {
    const baseline = { essentialsDependencyVersion: '2.0.0', typeNames: {} };
    const unknown = { ...extracted, essentialsDependencyVersion: null };
    assert.equal(assemble({ facts: unknown, baseline, formSidecar: null, release }).doc.essentialsDependencyVersion, undefined);
  });

  it('fails an extraction that found no TypeNames', () => {
    const empty = { ...extracted, typeNames: {} };
    const { doc } = assemble({ facts: empty, baseline: null, formSidecar: null, release });
    assert.deepEqual(gate({ doc, facts: empty, formSidecar: null }).errors, ['metadata-extract found no factory TypeNames']);
  });

  it("fails an extraction that couldn't read the assemblies, even with a baseline to fall back on", () => {
    const unread = { ...extracted, typeNames: { testDevice: facts({ interfaces: null, schema: null }) } };
    const baseline = { typeNames: { testDevice: { interfaces: ['IOld'], schema: schemaWith('host') } } };
    const { doc } = assemble({ facts: unread, baseline, formSidecar: null, release });
    assert.match(gate({ doc, facts: unread, formSidecar: null }).errors[0], /couldn't read the built assemblies/);
  });

  it('warns when only some typeNames have no interfaces', () => {
    const partial = { ...extracted, typeNames: { testDevice: facts(), otherDevice: facts({ interfaces: null }) } };
    const { doc } = assemble({ facts: partial, baseline: null, formSidecar: null, release });
    const { errors, warnings } = gate({ doc, facts: partial, formSidecar: null });
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, ["metadata-extract couldn't read the interfaces of otherDevice"]);
  });

  it("passes the extractor's warnings on as gate warnings", () => {
    const warned = { ...extracted, warnings: ['TestConfig.Port: left out of the schema, missing reference: Crestron'] };
    const { doc } = assemble({ facts: warned, baseline: null, formSidecar: null, release });
    const { errors, warnings } = gate({ doc, facts: warned, formSidecar: null });
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, ['metadata-extract: TestConfig.Port: left out of the schema, missing reference: Crestron']);
  });

  it('gives UI kinds no typeNames', () => {
    const { doc } = assemble({ facts: null, baseline: null, formSidecar: null, release: { ...release, kind: 'userInterface' } });
    assert.deepEqual(doc.typeNames, {});
    assert.equal(doc.minimumEssentialsVersion, undefined);
    assert.equal(doc.essentialsDependencyVersion, undefined);
    assert.deepEqual(gate({ doc, facts: { typeNames: {} }, formSidecar: null }).errors, []);
  });
});

describe('diff', () => {
  it('lists what changed since the baseline', () => {
    const { doc } = assemble({ facts: { typeNames: { a: facts(), b: facts() } }, baseline: null, formSidecar: null, release });
    const baseline = {
      version: '1.1.0',
      typeNames: { a: { interfaces: ['IOld'], schema: schemaWith('host'), routingPorts: { inputs: [port('HdmiIn1')], outputs: [] } }, c: {} },
    };
    assert.deepEqual(diff(baseline, doc), {
      baselineVersion: '1.1.0',
      added: ['b'],
      removed: ['c'],
      changed: { a: { interfaces: { added: ['IRoutingSinkWithFeedback'], removed: ['IOld'] } } },
    });
    assert.equal(diff(null, doc), null);
  });
});

describe('helpers', () => {
  it('derive labels, versions and asset types', () => {
    assert.equal(labelFor('plugin', 'epi-epson-projector'), 'Epson Projector');
    assert.equal(labelFor('essentials', 'Essentials'), 'Essentials');
    assert.equal(versionOf('v4.0.0-feature-x.5'), '4.0.0-feature-x.5');
    assert.equal(assetTypeOf('a.CPLZ'), 'cplz');
    assert.equal(assetTypeOf('a.nupkg'), null);
  });
});

describe('AI agent gaps', () => {
  const release = {
    kind: 'plugin',
    packageId: 'PepperDash.Essentials.Plugins.Test',
    label: 'Test',
    tag: 'v1.0.0',
    repoUrl: 'https://github.com/PepperDash/epi-test',
    commitSha: 'a'.repeat(40),
    publishedAt: '2026-11-04T12:00:00Z',
    assets: [],
  };
  const schema = schemaWith('host', 'displayDeviceKey');
  schema.$defs.propertiesConfig.properties.inputs = {
    $id: '#root/inputs',
    type: 'array',
    items: { $id: '#root/inputs/items', type: 'object', properties: { key: { $id: '#root/inputs/items/key', type: 'string' } } },
  };
  const extracted = {
    typeNames: {
      testDevice: facts({
        schema,
        routingPorts: { inputs: [port('HdmiIn1')], outputs: [], unresolved: ['src/Device.cs:40: new RoutingInputPort(key, ...)'] },
      }),
    },
  };
  const assembled = () => assemble({ facts: extracted, baseline: null, formSidecar: null, release });
  const answer = (overrides = {}) => ({
    typeNames: [{
      typeName: 'testDevice',
      label: 'Test Device',
      description: 'A test device over TCP.',
      propertyDescriptions: [
        { path: 'host', description: 'The device address.' },
        { path: 'inputs[].key', description: 'The input key.' },
        { path: 'invented', description: 'Not a property.' },
      ],
      routingPorts: { inputs: [port('hdmiIn1'), port('HdmiIn2')], outputs: [port('AudioOut')] },
      formMetadata: [
        { path: 'displayDeviceKey', formElement: 'SelectInputText', dataset: 'devices' },
        { path: 'host', formElement: 'SelectInputText', dataset: 'devices' },
      ],
      ...overrides,
    }],
  });

  it('lists what nothing filled', () => {
    const { doc, report } = assembled();
    const [gap] = findGaps({ doc, report, facts: extracted });
    assert.equal(gap.typeName, 'testDevice');
    assert.equal(gap.deviceClass, 'Device');
    assert.equal(gap.label, true);
    assert.equal(gap.description, true);
    assert.deepEqual(gap.properties, ['host', 'displayDeviceKey', 'inputs', 'inputs[].key']);
    assert.equal(gap.unresolvedPorts.length, 1);
    // Named like a reference; inputs[].key isn't (the input's own key)
    assert.deepEqual(gap.formCandidates, ['displayDeviceKey']);
  });

  it('has nothing to ask for when the baseline filled it all', () => {
    const { doc } = assembled();
    const entry = { ...doc.typeNames.testDevice, label: 'Test', description: 'Described.', formMetadata: formEntry('#root/host') };
    for (const p of Object.values(entry.schema.$defs.propertiesConfig.properties)) p.description = 'Described.';
    entry.schema.$defs.propertiesConfig.properties.inputs.items.properties.key.description = 'Described.';
    const baseline = { typeNames: { testDevice: { ...entry, routingPorts: { inputs: [port('HdmiIn1')], outputs: [] } } } };
    const again = assemble({ facts: extracted, baseline, formSidecar: null, release });
    assert.deepEqual(findGaps({ ...again, facts: extracted }), []);
  });

  it('fills only the gaps, and records the agent', () => {
    const { doc, report } = assembled();
    const gaps = findGaps({ doc, report, facts: extracted });
    assert.ok(validateAgentOutput(answer()));
    const { doc: filled, report: filledReport, filled: notes } = applyAgent({ doc, report, gaps, result: answer(), agent: 'claude-opus-5-5' });
    const entry = filled.typeNames.testDevice;
    assert.equal(entry.label, 'Test Device');
    assert.equal(entry.description, 'A test device over TCP.');
    assert.equal(schemaNodeAt(entry.schema, 'host').description, 'The device address.');
    assert.equal(schemaNodeAt(entry.schema, 'inputs[].key').description, 'The input key.');
    // An existing port isn't duplicated by a differently cased answer; new ones are added
    assert.deepEqual(entry.routingPorts.inputs.map((p) => p.name), ['HdmiIn1', 'HdmiIn2']);
    assert.deepEqual(entry.routingPorts.outputs.map((p) => p.name), ['AudioOut']);
    // host isn't a candidate, so only displayDeviceKey gets a form hint, pointed at its $id
    assert.deepEqual(entry.formMetadata.propertyMetadata.properties, {
      displayDeviceKey: { schemaId: '#root/displayDeviceKey', formElement: 'SelectInputText', items: { dataset: 'devices' } },
    });
    assert.deepEqual(filled.generator, { script: doc.generator.script, prompt: '1', agent: 'claude-opus-5-5', reusedFrom: null });
    assert.ok(notes.includes('testDevice: 2 property descriptions'));
    assert.deepEqual(gate({ doc: filled, facts: extracted, formSidecar: null }).errors, []);
    // The report describes the filled document, so the summary doesn't list what the agent filled
    const { sources, gaps: reportGaps } = filledReport.testDevice;
    assert.equal(sources.descriptions.agent, 2);
    assert.deepEqual(sources.descriptions.missing, ['displayDeviceKey', 'inputs']);
    assert.equal(sources.routingPorts, 'code + agent');
    assert.equal(sources.formMetadata, 'agent');
    assert.ok(!reportGaps.some((g) => g.startsWith('routingPorts')));
    assert.match(summarize({ doc: filled, report: filledReport, gateResult: { errors: [], warnings: [] }, changes: null, agent: { filled: notes } }),
      /2 agent, 2 missing/);
    // The inputs are untouched
    assert.equal(doc.typeNames.testDevice.label, undefined);
    assert.equal(report.testDevice.sources.routingPorts, 'code (partial)');
  });

  it('offers reference properties inside dictionary values as form candidates', () => {
    const dictionary = structuredClone(schema);
    dictionary.$defs.propertiesConfig.properties.endpoints = {
      $id: '#root/endpoints',
      type: 'object',
      additionalProperties: {
        $id: '#root/endpoints/additionalProperties',
        type: 'object',
        properties: { displayDeviceKey: { $id: '#root/endpoints/additionalProperties/displayDeviceKey', type: 'string' } },
      },
    };
    const dictFacts = { typeNames: { testDevice: facts({ schema: dictionary }) } };
    const { doc, report } = assemble({ facts: dictFacts, baseline: null, formSidecar: null, release });
    const gaps = findGaps({ doc, report, facts: dictFacts });
    assert.deepEqual(gaps[0].formCandidates, ['displayDeviceKey', 'endpoints{}.displayDeviceKey']);
    const result = answer({ formMetadata: [{ path: 'endpoints{}.displayDeviceKey', formElement: 'SelectInputText', dataset: 'devices' }] });
    const { doc: filled } = applyAgent({ doc, report, gaps, result, agent: 'claude-opus-5-5' });
    assert.equal(filled.typeNames.testDevice.formMetadata.propertyMetadata.properties.displayDeviceKey.schemaId,
      '#root/endpoints/additionalProperties/displayDeviceKey');
  });

  it('leaves the document alone when the agent answers nothing useful', () => {
    const { doc, report } = assembled();
    const gaps = findGaps({ doc, report, facts: extracted });
    const empty = answer({ label: null, description: '  ', propertyDescriptions: [], routingPorts: null, formMetadata: [] });
    const { doc: same, filled } = applyAgent({ doc, gaps, result: empty, agent: 'claude-opus-5-5' });
    assert.deepEqual(filled, []);
    assert.deepEqual(same, doc);
  });

  it('rejects an answer outside its schema', () => {
    assert.equal(validateAgentOutput({ typeNames: [{ typeName: 'x' }] }), false);
    const badDataset = answer({ formMetadata: [{ path: 'a', formElement: 'SelectInputText', dataset: 'specifiedOptions' }] });
    assert.equal(validateAgentOutput(badDataset), false);
  });
});

describe('schemaIds through dictionaries', () => {
  // Shaped like the extractor's ScreenLiftController and EssentialsRoomCombiner schemas
  const schema = {
    $defs: {
      propertiesConfig: {
        properties: {
          relays: {
            $id: '#root/relays',
            type: 'object',
            additionalProperties: {
              $id: '#root/relays/additionalProperties',
              type: 'object',
              properties: { deviceKey: { $id: '#root/relays/additionalProperties/deviceKey', type: 'string' } },
            },
          },
          scenarios: {
            $id: '#root/scenarios',
            type: 'array',
            items: {
              $id: '#root/scenarios/items',
              properties: { uiMap: { $id: '#root/scenarios/items/uiMap', type: 'object', additionalProperties: { type: 'string' } } },
            },
          },
        },
      },
    },
  };
  const form = (properties) => ({ propertyMetadata: { properties } });
  const select = (schemaId) => ({ schemaId, formElement: 'SelectInputText', items: { dataset: 'devices' } });

  it("walks a dictionary key the mocks named to the dictionary's values", () => {
    const { formMetadata } = resolveSchemaIds(
      form({ raise: select('#root/propertiesConfig/relays/raise/deviceKey') }), schema);
    assert.equal(formMetadata.propertyMetadata.properties.raise.schemaId, '#root/relays/additionalProperties/deviceKey');
  });

  it('reads patternProperties as the values of a dictionary, and leaves out an unnamed $id', () => {
    const { formMetadata } = resolveSchemaIds(
      form({ map: select('#root/propertiesConfig/scenarios/uiMap/patternProperties') }), schema);
    // The extractor gives a string dictionary's values no $id, so there's nothing to point at
    assert.equal(formMetadata.propertyMetadata.properties.map.schemaId, '#root/propertiesConfig/scenarios/uiMap/patternProperties');
  });

  it('matches a dictionary key against its own pattern, and leaves several matches unresolved', () => {
    const patterned = {
      $defs: {
        propertiesConfig: {
          properties: {
            ports: {
              $id: '#root/ports',
              type: 'object',
              patternProperties: {
                '^video_': { $id: '#root/ports/video', properties: { deviceKey: { $id: '#root/ports/video/deviceKey' } } },
                '^audio_': { $id: '#root/ports/audio', properties: { deviceKey: { $id: '#root/ports/audio/deviceKey' } } },
              },
              additionalProperties: { $id: '#root/ports/other', properties: { deviceKey: { $id: '#root/ports/other/deviceKey' } } },
            },
          },
        },
      },
    };
    const id = (schemaId) => resolveSchemaIds(form({ p: select(schemaId) }), patterned).formMetadata.propertyMetadata.properties.p.schemaId;
    assert.equal(id('#root/ports/audio_1/deviceKey'), '#root/ports/audio/deviceKey');
    assert.equal(id('#root/ports/aux/deviceKey'), '#root/ports/other/deviceKey');
    // Two patterns: "patternProperties" alone can't say which
    assert.equal(id('#root/ports/patternProperties/deviceKey'), '#root/ports/patternProperties/deviceKey');
  });

  it('walks an array of dictionaries, and a dictionary key named like a keyword', () => {
    const nested = {
      $defs: {
        propertiesConfig: {
          properties: {
            scenarios: {
              $id: '#root/scenarios',
              type: 'array',
              items: {
                $id: '#root/scenarios/items',
                type: 'object',
                patternProperties: { '^.*$': { $id: '#root/scenarios/items/value', properties: { deviceKey: { $id: '#root/scenarios/items/value/deviceKey' } } } },
              },
            },
            map: {
              $id: '#root/map',
              type: 'object',
              additionalProperties: { $id: '#root/map/value', properties: { deviceKey: { $id: '#root/map/value/deviceKey' } } },
            },
          },
        },
      },
    };
    const id = (schemaId) => resolveSchemaIds(form({ p: select(schemaId) }), nested).formMetadata.propertyMetadata.properties.p.schemaId;
    assert.equal(id('#root/propertiesConfig/scenarios/patternProperties/deviceKey'), '#root/scenarios/items/value/deviceKey');
    assert.equal(id('#root/propertiesConfig/map/items/deviceKey'), '#root/map/value/deviceKey');
  });

  const extracted = { typeNames: { lift: facts({ schema }) } };

  it("drops the baseline's formMetadata that points at nothing, with a warning", () => {
    const baseline = {
      typeNames: {
        lift: {
          formMetadata: form({
            raise: select('#root/propertiesConfig/relays/raise/deviceKey'),
            map: select('#root/propertiesConfig/scenarios/uiMap/patternProperties'),
          }),
        },
      },
    };
    const { doc, report } = assemble({ facts: extracted, baseline, formSidecar: null, release });
    assert.deepEqual(Object.keys(doc.typeNames.lift.formMetadata.propertyMetadata.properties), ['raise']);
    const { errors, warnings } = gate({ doc, facts: extracted, formSidecar: null, report });
    assert.deepEqual(errors, []);
    assert.match(warnings[0], /lift: left out the baseline's formMetadata for map/);
  });

  it('drops formMetadata altogether when nothing in it is left', () => {
    const baseline = { typeNames: { lift: { formMetadata: form({ map: select('#root/gone') }) } } };
    const { doc } = assemble({ facts: extracted, baseline, formSidecar: null, release });
    assert.equal(doc.typeNames.lift.formMetadata, undefined);
  });

  it("still fails on the repo's own sidecar when it points at nothing", () => {
    const formSidecar = { typeNames: { lift: form({ map: select('#root/gone') }) } };
    const { doc, report } = assemble({ facts: extracted, baseline: null, formSidecar, release });
    assert.match(gate({ doc, facts: extracted, formSidecar, report }).errors[0], /points at #root\/gone/);
  });
});

describe('declared typeNames', () => {
  const extracted = { typeNames: { testDevice: facts() } };
  const processor = { label: 'RMC4', interfaces: ['IControlSystem'], schema: schemaWith('host') };
  const typeNamesSidecar = { typeNames: { rmc4: processor } };

  it('adds them next to the factory typeNames, and passes the gate', () => {
    const { doc, report } = assemble({ facts: extracted, baseline: null, formSidecar: null, typeNamesSidecar, release });
    assert.deepEqual(Object.keys(doc.typeNames).sort(), ['rmc4', 'testDevice']);
    assert.deepEqual(doc.typeNames.rmc4, { ...processor, deviceKind: 'device' });
    assert.equal(report.rmc4.sources.declared, true);
    assert.deepEqual(gate({ doc, facts: extracted, formSidecar: null, typeNamesSidecar, report }), { errors: [], warnings: [] });
  });

  it('asks the agent about nothing for them', () => {
    const { doc, report } = assemble({ facts: extracted, baseline: null, formSidecar: null, typeNamesSidecar, release });
    assert.ok(!findGaps({ doc, report, facts: extracted }).some((g) => g.typeName === 'rmc4'));
  });

  it("fills what the declaration leaves out from the baseline, and takes the form sidecar's formMetadata", () => {
    const baseline = { typeNames: { RMC4: { description: 'From the baseline', label: 'Old label' } } };
    const formSidecar = { typeNames: { rmc4: formEntry('#root/host') } };
    const { doc } = assemble({ facts: extracted, baseline, formSidecar, typeNamesSidecar, release });
    assert.equal(doc.typeNames.rmc4.label, 'RMC4');
    assert.equal(doc.typeNames.rmc4.description, 'From the baseline');
    assert.equal(doc.typeNames.rmc4.formMetadata.propertyMetadata.properties.host.schemaId, '#root/host');
  });

  it("keeps the baseline's routing ports when a declaration has none", () => {
    const baseline = { typeNames: { rmc4: { routingPorts: { inputs: [port('HdmiIn1')], outputs: [] } } } };
    const { doc, report } = assemble({ facts: extracted, baseline, formSidecar: null, typeNamesSidecar, release });
    assert.deepEqual(doc.typeNames.rmc4.routingPorts, baseline.typeNames.rmc4.routingPorts);
    assert.equal(report.rmc4.sources.routingPorts, 'baseline');
    const declaredPorts = { typeNames: { rmc4: { ...processor, routingPorts: { inputs: [], outputs: [port('HdmiOut')] } } } };
    const declared = assemble({ facts: extracted, baseline, formSidecar: null, typeNamesSidecar: declaredPorts, release });
    assert.deepEqual(declared.doc.typeNames.rmc4.routingPorts.outputs.map((p) => p.name), ['HdmiOut']);
    assert.equal(declared.report.rmc4.sources.routingPorts, 'declared');
  });

  it('fails two declarations that differ only in case', () => {
    const sidecar = { typeNames: { rmc4: processor, RMC4: processor } };
    const { doc } = assemble({ facts: extracted, baseline: null, formSidecar: null, typeNamesSidecar: sidecar, release });
    const { errors } = gate({ doc, facts: extracted, formSidecar: null, typeNamesSidecar: sidecar });
    assert.ok(errors.some((e) => /RMC4 and rmc4 differ only in case/.test(e)));
  });

  it('fails a declaration of a factory typeName, in any case', () => {
    const sidecar = { typeNames: { TestDevice: processor } };
    const { doc } = assemble({ facts: extracted, baseline: null, formSidecar: null, typeNamesSidecar: sidecar, release });
    assert.equal(doc.typeNames.TestDevice, undefined);
    const { errors } = gate({ doc, facts: extracted, formSidecar: null, typeNamesSidecar: sidecar });
    assert.match(errors[0], /TestDevice is also a factory TypeName \(testDevice\)/);
  });

  it('fails a declaration the schema rejects', () => {
    const sidecar = { typeNames: { rmc4: { label: 'RMC4' } } };
    const { doc } = assemble({ facts: extracted, baseline: null, formSidecar: null, typeNamesSidecar: sidecar, release });
    const { errors } = gate({ doc, facts: extracted, formSidecar: null, typeNamesSidecar: sidecar });
    assert.ok(errors.some((e) => e.startsWith('.pepperdash/type-names.json:')));
  });
});
