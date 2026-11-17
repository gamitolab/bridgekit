import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { assertCliDistFresh } from './helpers/cliDist.js';

const cliRoot = process.cwd();
const repoRoot = path.resolve(cliRoot, '../..');
const cliEntry = path.join(cliRoot, 'dist/index.js');
const generatedRoot = path.join(cliRoot, 'build/generated-fixtures');
const goodFixturesDir = path.join(generatedRoot, 'kotlin-good');
const futureRedFixturesDir = path.join(generatedRoot, 'kotlin-red');
const knownBadFixturesDir = path.join(generatedRoot, 'kotlin-known-bad');
const stateRuntimeFixturesDir = path.join(generatedRoot, 'kotlin-state-runtime');
const androidRoot = path.join(repoRoot, 'apps/example/android');
const fixturesDir = path.join(cliRoot, 'src/__tests__/fixtures');

// The negative compiler gate is opt-in because it shells out to Gradle. It must
// report as SKIPPED rather than passing: an early `return` inside the test body
// made an unset env var look like a green compiler proof, so any runner that
// dropped the variable silently downgraded the gate to a no-op.
const itWithKotlinNegativeGate = process.env.BRIDGEKIT_RUN_KOTLIN_NEGATIVE === '1' ? it : it.skip;

function ensureBuiltCli(): void {
  // Fixtures come from dist/index.js. A dist compiled before a merge made the Gradle
  // gates fail with the OLD generator's symptoms (android.util.Base64 null stubs).
  assertCliDistFresh(cliRoot);
}

function generateKotlin(contractFiles: Record<string, string>, outDir: string): void {
  ensureBuiltCli();
  const contractsDir = path.join(generatedRoot, 'contracts', path.basename(outDir));
  rmSync(contractsDir, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(contractsDir, { recursive: true });

  for (const [fileName, source] of Object.entries(contractFiles)) {
    writeFileSync(path.join(contractsDir, fileName), source, 'utf8');
  }

  const result = spawnSync(
    process.execPath,
    [
      cliEntry,
      'generate',
      '--contracts',
      `${contractsDir}/*.contract.ts`,
      '--out-dir',
      outDir,
      '--platform',
      'kotlin',
      '--package',
      'com.bridgekit.generated.fixtures',
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );

  if (result.status !== 0) {
    throw new Error(
      `Kotlin fixture generation failed (${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
}

function runGradleCompile(fixturesDir: string) {
  return spawnSync(
    './gradlew',
    [':app:compileDebugKotlin', `-PbridgekitGeneratedFixturesDir=${fixturesDir}`],
    { cwd: androidRoot, encoding: 'utf8', timeout: 15 * 60_000 },
  );
}

function writeKotlinStateRoundTripTest(fixturesDir: string): void {
  writeFileSync(
    path.join(fixturesDir, 'CompileStateCompoundRuntimeTest.kt'),
    `package com.bridgekit.generated.fixtures

import com.bridgekit.runtime.BridgeValue
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class CompileStateCompoundRuntimeTest {
    @Test
    fun stateProviderEncodeAndCallerDecodeRoundTripCompoundValue() = runBlocking {
        val expected = Profile(
            id = "round-trip",
            tags = listOf("alpha", "beta"),
            updatedAt = Instant.parse("2024-03-04T05:06:07Z"),
            status = ProfileStatus.Active(
                since = Instant.parse("2024-03-05T06:07:08Z")
            )
        )
        val adapter = CompileStateCompoundContract.inbound(
            object : CompileStateCompound {
                override val large = MutableStateFlow(9_007_199_254_740_993L)
                override val initialDate = MutableStateFlow(Instant.parse("2024-03-04T05:06:07.890Z"))
                override val payload = MutableStateFlow(byteArrayOf(0, 1, 2, 254.toByte(), 255.toByte()))
                override val negativeZero = MutableStateFlow(-0.0)
                override val positiveZero = MutableStateFlow(0.0)
                override val emptyObject = MutableStateFlow(EmptyObject())
                override val emptyRecord = MutableStateFlow<Map<String, String>>(emptyMap())
                override val emptyArray = MutableStateFlow<List<String>>(emptyList())
                override val collections = MutableStateFlow(
                    Collections(CollectionsObject(), emptyMap(), emptyList())
                )
                override val profile = MutableStateFlow(expected)
            }
        )

        val initials = adapter.stateInitials
        val largeInitial = CompileStateCompoundContract.outbound(StateCaller(initials.getValue("large"))).large.first()
        assertTrue(largeInitial is BridgeValue.Available)
        assertEquals(9_007_199_254_740_993L, (largeInitial as BridgeValue.Available).value)

        val dateInitial = CompileStateCompoundContract.outbound(StateCaller(initials.getValue("initialDate"))).initialDate.first()
        assertTrue("date stateInitials value became unavailable", dateInitial is BridgeValue.Available)
        assertEquals(
            Instant.parse("2024-03-04T05:06:07.890Z"),
            (dateInitial as BridgeValue.Available).value
        )

        assertEquals("AAEC/v8=", initials.getValue("payload"))

        val negativeZeroInitial = CompileStateCompoundContract.outbound(StateCaller(initials.getValue("negativeZero"))).negativeZero.first()
        assertTrue(negativeZeroInitial is BridgeValue.Available)
        assertEquals(Double.NEGATIVE_INFINITY, 1.0 / (negativeZeroInitial as BridgeValue.Available).value, 0.0)
        val positiveZeroInitial = CompileStateCompoundContract.outbound(StateCaller(initials.getValue("positiveZero"))).positiveZero.first()
        assertTrue(positiveZeroInitial is BridgeValue.Available)
        assertEquals(Double.POSITIVE_INFINITY, 1.0 / (positiveZeroInitial as BridgeValue.Available).value, 0.0)

        val emptyObjectInitial = CompileStateCompoundContract.outbound(StateCaller(initials.getValue("emptyObject"))).emptyObject.first()
        assertTrue(emptyObjectInitial is BridgeValue.Available)
        val emptyRecordInitial = CompileStateCompoundContract.outbound(StateCaller(initials.getValue("emptyRecord"))).emptyRecord.first()
        assertTrue(emptyRecordInitial is BridgeValue.Available)
        assertTrue((emptyRecordInitial as BridgeValue.Available).value.isEmpty())
        val emptyArrayInitial = CompileStateCompoundContract.outbound(StateCaller(initials.getValue("emptyArray"))).emptyArray.first()
        assertTrue(emptyArrayInitial is BridgeValue.Available)
        assertTrue((emptyArrayInitial as BridgeValue.Available).value.isEmpty())
        val collectionsInitial = CompileStateCompoundContract.outbound(StateCaller(initials.getValue("collections"))).collections.first()
        assertTrue(collectionsInitial is BridgeValue.Available)
        val collections = (collectionsInitial as BridgeValue.Available).value
        assertTrue(collections.record.isEmpty())
        assertTrue(collections.array.isEmpty())

        val wire = adapter.stateFlows().getValue("profile").first()
        assertTrue("state provider must encode compound values to a wire map", wire is Map<*, *>)

        val client = CompileStateCompoundContract.outbound(StateCaller(wire))
        val decoded = client.profile.first()

        assertTrue(decoded is BridgeValue.Available)
        assertEquals(expected, (decoded as BridgeValue.Available).value)
    }
}

private class StateCaller(private val wire: Any?) : OutboundCaller {
    override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = null
    override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
    override fun fire(member: String, payload: Map<String, Any?>?) = Unit
    override fun stream(member: String, payload: Map<String, Any?>?): Flow<Any?> = kotlinx.coroutines.flow.emptyFlow()
    override fun state(member: String): StateFlow<BridgeValue<Any?>> =
        MutableStateFlow(BridgeValue.Available(wire))
}
`,
    'utf8',
  );
}

function writeKotlinDecodeErrorsRuntimeTest(fixturesDir: string): void {
  const generated = readFileSync(path.join(fixturesDir, 'CompileDecodeErrorsContract.kt'), 'utf8');
  const int64Tag = generated.match(/"(int64:[0-9a-f]+)" -> SaveParamsChoice\.Opt1/)?.[1];
  if (!int64Tag) throw new Error('decode-errors fixture: int64 oneOf tag not found');
  writeFileSync(
    path.join(fixturesDir, 'CompileDecodeErrorsRuntimeTest.kt'),
    `package com.bridgekit.generated.fixtures

import com.bridgekit.runtime.BridgeKitDecodeException
import com.bridgekit.runtime.BridgeValue
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class CompileDecodeErrorsRuntimeTest {
    private val adapter = CompileDecodeErrorsContract.inbound(
        object : CompileDecodeErrors {
            override suspend fun save(params: SaveParams): String = "ok"
            override suspend fun count(): Double = 1.0
            override suspend fun maybeCount(): Double? = null
            override suspend fun large(): Long = 1L
            override suspend fun mode(): ModeResult = ModeResult.values()[0]
            override suspend fun level(): LevelResult = LevelResult.values()[0]
            override suspend fun shape(): ShapeResult = ShapeResult.Square(side = 1.0)
            override suspend fun items(): List<ItemsResultItem> = emptyList()
            override fun ticks(): Flow<Double> = emptyFlow()
        }
    )

    private fun item(
        id: Any? = "1",
        blob: Any? = "AAE=",
        counts: Any? = mapOf("a" to "1"),
        pair: Any? = listOf("p", "2"),
    ): Map<String, Any?> = mapOf("id" to id, "at" to 0.0, "blob" to blob, "counts" to counts, "pair" to pair)

    private fun save(vararg overrides: Pair<String, Any?>): Map<String, Any?> = mapOf(
        "items" to listOf(item()),
        "grid" to listOf(listOf("1")),
        "shape" to mapOf("kind" to "circle", "radius" to 1.0),
        "mode" to "fast",
        "level" to 0,
        "choice" to mapOf("@t" to "${int64Tag}", "@v" to "5"),
    ) + overrides

    private fun inboundFailure(payload: Map<String, Any?>): BridgeKitDecodeException =
        assertThrows(BridgeKitDecodeException::class.java) { runBlocking { adapter.invoke("save", payload) } }

    private fun outboundFailure(member: String, wire: Any?): BridgeKitDecodeException {
        val client = CompileDecodeErrorsContract.outbound(ResultCaller(wire))
        return assertThrows(BridgeKitDecodeException::class.java) {
            runBlocking {
                when (member) {
                    "count" -> client.count()
                    "maybeCount" -> client.maybeCount()
                    "large" -> client.large()
                    "mode" -> client.mode()
                    "level" -> client.level()
                    "shape" -> client.shape()
                    "items" -> client.items()
                    else -> error(member)
                }
            }
        }
    }

    @Test
    fun validPayloadDecodes() = runBlocking {
        assertEquals("ok", adapter.invoke("save", save()))
    }

    @Test
    fun inboundFailuresCarryTheFullValuePath() {
        assertEquals("items[1].id", inboundFailure(save("items" to listOf(item(), item(id = "x")))).field)
        assertEquals("items[0].id", inboundFailure(save("items" to listOf(item(id = 7.0)))).field)
        assertEquals("grid[1][1]", inboundFailure(save("grid" to listOf(listOf("1"), listOf("2", 3.0)))).field)
        assertEquals("shape.kind", inboundFailure(save("shape" to mapOf("kind" to "triangle"))).field)
        assertEquals("items[0].blob", inboundFailure(save("items" to listOf(item(blob = "AQ*D")))).field)
        assertEquals("items[0].counts.a", inboundFailure(save("items" to listOf(item(counts = mapOf("a" to "x"))))).field)
        assertEquals("items[0].pair[1]", inboundFailure(save("items" to listOf(item(pair = listOf("p", "z"))))).field)
        assertEquals("items[0].pair", inboundFailure(save("items" to listOf(item(pair = listOf("p"))))).field)
        assertEquals("mode", inboundFailure(save("mode" to "medium")).field)
        assertEquals("level", inboundFailure(save("level" to 7)).field)
        assertEquals("choice.@t=bogus", inboundFailure(save("choice" to mapOf("@t" to "bogus"))).field)
        assertEquals("choice.opt1", inboundFailure(save("choice" to mapOf("@t" to "${int64Tag}", "@v" to "q"))).field)
        assertEquals("items", inboundFailure(save("items" to "nope")).field)
        assertEquals("Long", inboundFailure(save("items" to listOf(item(id = "x")))).expectedType)
    }

    @Test
    fun outboundResultFailuresCarryTheResultPath() {
        assertEquals("result", outboundFailure("count", "x").field)
        assertEquals("Double", outboundFailure("count", "x").expectedType)
        assertEquals("result", outboundFailure("count", null).field)
        assertEquals("result", outboundFailure("maybeCount", "x").field)
        assertEquals("result", outboundFailure("large", "abc").field)
        assertEquals("result", outboundFailure("mode", "medium").field)
        assertEquals("result", outboundFailure("level", 9).field)
        assertEquals("result", outboundFailure("shape", "not a map").field)
        assertEquals("result.kind", outboundFailure("shape", mapOf("kind" to "hex")).field)
        assertEquals("result[0].id", outboundFailure("items", listOf(item(id = "x"))).field)
        assertNull(runBlocking { CompileDecodeErrorsContract.outbound(ResultCaller(null)).maybeCount() })
    }
}

private class ResultCaller(private val wire: Any?) : OutboundCaller {
    override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = wire
    override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = wire
    override fun fire(member: String, payload: Map<String, Any?>?) = Unit
    override fun stream(member: String, payload: Map<String, Any?>?): Flow<Any?> = emptyFlow()
    override fun state(member: String): StateFlow<BridgeValue<Any?>> = MutableStateFlow(BridgeValue.Available(wire))
}
`,
    'utf8',
  );
}

function writeKotlinStreamParamsRuntimeTest(fixturesDir: string): void {
  writeFileSync(
    path.join(fixturesDir, 'CompileStreamParamsRuntimeTest.kt'),
    `package com.bridgekit.generated.fixtures

import com.bridgekit.runtime.BridgeValue
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CompileStreamParamsRuntimeTest {
    private val received = mutableListOf<Any?>()

    private val adapter = CompileStreamParamsContract.inbound(
        object : CompileStreamParams {
            override fun items(params: ItemsParams): Flow<ItemsValue> {
                received += params
                return flowOf(ItemsValue(n = params.limit ?: -1.0))
            }
            override fun ticks(params: TicksParams): Flow<Double> {
                received += params
                return flowOf(params.every)
            }
            override fun labels(params: LabelsParams): Flow<String> {
                received += params
                return flowOf(params.prefix + "!")
            }
            override fun plain(): Flow<String> = flowOf("plain")
        }
    )

    @Test
    fun providerReceivesDecodedStreamParams() = runBlocking {
        assertEquals(mapOf("n" to 3.0), adapter.openStream("items", mapOf("topic" to "news", "limit" to 3.0)).first())
        assertEquals(2.5, adapter.openStream("ticks", mapOf("every" to 2.5)).first())
        assertEquals("a!", adapter.openStream("labels", mapOf("prefix" to "a")).first())
        assertEquals("plain", adapter.openStream("plain", null).first())
        assertEquals(
            listOf(ItemsParams(topic = "news", limit = 3.0), TicksParams(every = 2.5), LabelsParams(prefix = "a")),
            received,
        )
    }

    @Test
    fun clientSendsEncodedStreamParams() = runBlocking {
        val caller = RecordingCaller()
        val client = CompileStreamParamsContract.outbound(caller)
        client.items(ItemsParams(topic = "news", limit = 3.0)).first()
        client.ticks(TicksParams(every = 2.5)).first()
        client.plain().first()
        assertEquals(
            listOf(
                "items" to mapOf("topic" to "news", "limit" to 3.0),
                "ticks" to mapOf("every" to 2.5),
                "plain" to null,
            ),
            caller.calls,
        )
        client.items(ItemsParams(topic = "x")).first()
        assertNull((caller.calls.last().second as Map<*, *>)["limit"])
    }
}

private class RecordingCaller : OutboundCaller {
    val calls = mutableListOf<Pair<String, Map<String, Any?>?>>()
    override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = null
    override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
    override fun fire(member: String, payload: Map<String, Any?>?) = Unit
    override fun stream(member: String, payload: Map<String, Any?>?): Flow<Any?> {
        calls += member to payload
        return when (member) {
            "items" -> flowOf(mapOf("n" to 1.0))
            "ticks" -> flowOf(1.0)
            else -> flowOf("x")
        }
    }
    override fun state(member: String): StateFlow<BridgeValue<Any?>> = MutableStateFlow(BridgeValue.Available(null))
}
`,
    'utf8',
  );
}

function writeKotlinBinaryRuntimeTest(fixturesDir: string): void {
  writeFileSync(
    path.join(fixturesDir, 'CompileBinaryRuntimeTest.kt'),
    `package com.bridgekit.generated.fixtures

import com.bridgekit.runtime.BridgeKitDecodeException
import com.bridgekit.runtime.BridgeValue
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class CompileBinaryRuntimeTest {
    private val received = mutableListOf<ByteArray>()
    private val adapter = CompileBinaryContract.inbound(
        object : CompileBinary {
            override suspend fun echo(params: EchoParams): ByteArray {
                received += params.blob
                return params.blob
            }
        }
    )

    private fun client(wire: Any?) = CompileBinaryContract.outbound(BlobCaller(wire))

    // wire, bytes, padded re-encoding (same table as the Swift generator test)
    private val valid = listOf(
        Triple("AQ==", byteArrayOf(1), "AQ=="),
        Triple("AQ", byteArrayOf(1), "AQ=="),
        Triple("AQI=", byteArrayOf(1, 2), "AQI="),
        Triple("AQI", byteArrayOf(1, 2), "AQI="),
        Triple("AQID", byteArrayOf(1, 2, 3), "AQID"),
        Triple("", byteArrayOf(), ""),
        Triple("AAEC/v8=", byteArrayOf(0, 1, 2, 254.toByte(), 255.toByte()), "AAEC/v8="),
        Triple("+/+/", byteArrayOf(0xfb.toByte(), 0xff.toByte(), 0xbf.toByte()), "+/+/"),
    )

    private val invalid = listOf(
        "AQ*D", "A", "AQ=", "AQ==AQ==", "AQ===", "=AQ=", "A=Q=", "AQIDA",
        " AQ==", "AQ== ", "AQ\\nID", "AQ\\r\\n", "\\tAQID", "AQ-_", "AQ%3D",
    )

    @Test
    fun providerAcceptsPaddedAndUnpaddedAndEmitsPadded() = runBlocking {
        for ((wire, bytes, padded) in valid) {
            received.clear()
            val out = adapter.invoke("echo", mapOf("blob" to wire))
            assertArrayEquals("inbound '$wire'", bytes, received.single())
            assertEquals("inbound '$wire' emitted", padded, out)
        }
    }

    @Test
    fun clientAcceptsPaddedAndUnpadded() = runBlocking {
        for ((wire, bytes, _) in valid) {
            assertArrayEquals("outbound '$wire'", bytes, client(wire).echo(EchoParams(blob = byteArrayOf())))
        }
    }

    @Test
    fun clientEncodesParamsPadded() = runBlocking {
        val caller = BlobCaller("")
        CompileBinaryContract.outbound(caller).echo(EchoParams(blob = byteArrayOf(1, 2)))
        assertEquals(mapOf("blob" to "AQI="), caller.lastPayload)
    }

    @Test
    fun everythingElseIsAValidationErrorWithThePath() {
        for (wire in invalid) {
            val inbound = assertThrows("inbound '$wire' must fail", BridgeKitDecodeException::class.java) {
                runBlocking { adapter.invoke("echo", mapOf("blob" to wire)) }
            }
            assertEquals("blob", inbound.field)
            assertEquals("ByteArray", inbound.expectedType)
            val outbound = assertThrows("outbound '$wire' must fail", BridgeKitDecodeException::class.java) {
                runBlocking { client(wire).echo(EchoParams(blob = byteArrayOf())) }
            }
            assertEquals("result", outbound.field)
        }
    }
}

private class BlobCaller(private val wire: Any?) : OutboundCaller {
    var lastPayload: Map<String, Any?>? = null
    override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? {
        lastPayload = payload
        return wire
    }
    override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = wire
    override fun fire(member: String, payload: Map<String, Any?>?) = Unit
    override fun stream(member: String, payload: Map<String, Any?>?): Flow<Any?> = emptyFlow()
    override fun state(member: String): StateFlow<BridgeValue<Any?>> = MutableStateFlow(BridgeValue.Available(wire))
}
`,
    'utf8',
  );
}

function runGradleRuntimeTest(fixturesDir: string) {
  return spawnSync(
    './gradlew',
    [':gamitolab_bridgekit:testDebugUnitTest', `-PbridgekitGeneratedRuntimeTestDir=${fixturesDir}`],
    { cwd: androidRoot, encoding: 'utf8', timeout: 15 * 60_000 },
  );
}

describe('Kotlin real compiler harness', () => {
  it('generates a known-good fixture directory for the example app Gradle gate', () => {
    generateKotlin(
      {
        'known-good.contract.ts': `import { defineContract, t } from '@gamitolab/bridgekit/contract';\nexport const KnownGood = defineContract('compile.kotlin-good', { methods: { greet: t.query(t.object({ name: t.string() }), t.string()) } });\n`,
        // CI compiles this directory through apps/example/android (ci-baseline.yml).
        'stream-params.contract.ts': readFileSync(
          path.join(fixturesDir, 'stream-params.fixture.ts'),
          'utf8',
        ),
        'binary.contract.ts': readFileSync(path.join(fixturesDir, 'binary.fixture.ts'), 'utf8'),
      },
      goodFixturesDir,
    );

    expect(existsSync(path.join(goodFixturesDir, 'CompileKotlinGoodContract.kt'))).toBe(true);
    const streams = readFileSync(
      path.join(goodFixturesDir, 'CompileStreamParamsContract.kt'),
      'utf8',
    );
    expect(streams).toContain(
      'fun items(params: ItemsParams): kotlinx.coroutines.flow.Flow<ItemsValue>',
    );
    expect(streams).toContain(
      'fun ticks(params: TicksParams): kotlinx.coroutines.flow.Flow<Double>',
    );
    expect(streams).toContain(
      'fun labels(params: LabelsParams): kotlinx.coroutines.flow.Flow<String>',
    );
    expect(streams).toContain('fun plain(): kotlinx.coroutines.flow.Flow<String>');
    expect(streams).toContain(
      'impl.ticks(CompileStreamParamsCodecs.decodeTicksParams(payload ?: emptyMap<String, Any?>()))',
    );
    expect(streams).toContain(
      'caller.stream("ticks", CompileStreamParamsCodecs.encodeTicksParams(params))',
    );
    expect(streams).toContain('caller.stream("plain", null)');
    const binary = readFileSync(path.join(goodFixturesDir, 'CompileBinaryContract.kt'), 'utf8');
    // android.util.Base64 skips foreign characters and is a null stub in JVM unit tests.
    expect(binary).not.toContain('android.util.Base64');
    expect(binary).toContain('fun decodeBridgeBase64(value: String): ByteArray?');
  });

  it('generates future RED fixture sources for state, collision, and keyword slices', () => {
    generateKotlin(
      {
        'state-compound.contract.ts': readFileSync(
          path.join(fixturesDir, 'state-compound.fixture.ts'),
          'utf8',
        ),
        'collision.contract.ts': readFileSync(
          path.join(fixturesDir, 'collision.fixture.ts'),
          'utf8',
        ),
        'keywords.contract.ts': readFileSync(path.join(fixturesDir, 'keywords.fixture.ts'), 'utf8'),
      },
      futureRedFixturesDir,
    );

    expect(existsSync(path.join(futureRedFixturesDir, 'CompileStateCompoundContract.kt'))).toBe(
      true,
    );
    expect(existsSync(path.join(futureRedFixturesDir, 'CompileKeywordsContract.kt'))).toBe(true);
  });

  itWithKotlinNegativeGate(
    'proves a deliberately malformed baseline fails Gradle for a compiler reason',
    () => {
      rmSync(knownBadFixturesDir, { recursive: true, force: true });
      const packageDir = path.join(knownBadFixturesDir, 'com/bridgekit/generated/fixtures');
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(
        path.join(packageDir, 'KnownBad.kt'),
        'package com.bridgekit.generated.fixtures\n\nfun knownBad(): String = 42\n',
        'utf8',
      );

      const result = runGradleCompile(knownBadFixturesDir);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status).not.toBe(0);
      expect(output).toMatch(/Compilation error|type mismatch|compileDebugKotlin/);
    },
  );

  it('runs CLI-02 Kotlin state round-trip and decode-error path runtime tests', () => {
    generateKotlin(
      {
        'state-compound.contract.ts': readFileSync(
          path.join(fixturesDir, 'state-compound.fixture.ts'),
          'utf8',
        ),
        'decode-errors.contract.ts': readFileSync(
          path.join(fixturesDir, 'decode-errors.fixture.ts'),
          'utf8',
        ),
        'stream-params.contract.ts': readFileSync(
          path.join(fixturesDir, 'stream-params.fixture.ts'),
          'utf8',
        ),
        'binary.contract.ts': readFileSync(path.join(fixturesDir, 'binary.fixture.ts'), 'utf8'),
      },
      stateRuntimeFixturesDir,
    );
    writeKotlinBinaryRuntimeTest(stateRuntimeFixturesDir);
    writeKotlinDecodeErrorsRuntimeTest(stateRuntimeFixturesDir);
    writeKotlinStreamParamsRuntimeTest(stateRuntimeFixturesDir);
    writeKotlinStateRoundTripTest(stateRuntimeFixturesDir);

    const result = runGradleRuntimeTest(stateRuntimeFixturesDir);
    const output = `${result.stdout}\n${result.stderr}`;

    if (result.status !== 0) {
      throw new Error(`Kotlin state round-trip runtime gate failed (${result.status}):\n${output}`);
    }
    expect(result.status).toBe(0);
    expect(output).toContain('BUILD SUCCESSFUL');
  });

  it('generates CLI-03 Kotlin params collision with suffixed caller types', () => {
    generateKotlin(
      {
        'collision.contract.ts': readFileSync(
          path.join(fixturesDir, 'collision.fixture.ts'),
          'utf8',
        ),
      },
      futureRedFixturesDir,
    );

    const sourceFile = readdirSync(futureRedFixturesDir).find((fileName) => {
      return (
        fileName.endsWith('Contract.kt') &&
        readFileSync(path.join(futureRedFixturesDir, fileName), 'utf8').includes('fooBar')
      );
    });
    expect(sourceFile).toBeDefined();

    const source = readFileSync(path.join(futureRedFixturesDir, sourceFile as string), 'utf8');
    const suffixedParamsMatch = source.match(/data class (FooBarParams_[A-Za-z0-9_]+)\(/);
    expect(suffixedParamsMatch).not.toBeNull();
    const suffixedParams = suffixedParamsMatch?.[1] as string;
    expect(source).toContain(`suspend fun fooBar(params: ${suffixedParams}): String`);
    expect(source).toContain(`decode${suffixedParams}(payload ?: emptyMap<String, Any?>())`);
    expect(source).toContain(`encode${suffixedParams}(params)`);
  });

  it('compiles CLI-04 Kotlin keyword and literal escaping fixture', () => {
    generateKotlin(
      {
        'keywords.contract.ts': readFileSync(path.join(fixturesDir, 'keywords.fixture.ts'), 'utf8'),
      },
      futureRedFixturesDir,
    );

    const result = runGradleCompile(futureRedFixturesDir);
    const output = `${result.stdout}\n${result.stderr}`;

    if (result.status !== 0) {
      throw new Error(`Kotlin keyword/literal compiler gate failed (${result.status}):\n${output}`);
    }
    expect(result.status).toBe(0);
    expect(output).toContain('BUILD SUCCESSFUL');
  });
});
