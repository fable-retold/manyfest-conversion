const libAssert = require('node:assert/strict');

const libFS = require('fs');
const libPath = require('path');
const libOS = require('os');
const libChildProcess = require('child_process');

const libPict = require('pict');
const libManyfest = require('manyfest');
const libPDFFormFiller = require('../source/services/Service-PDFFormFiller.js');
const libPDFFormCalculator = require('../source/services/Service-PDFFormCalculator.js');
const libConversionReport = require('../source/services/Service-ConversionReport.js');

// Self-contained: uses the committed 1907J fixture + an inline mapping, so this exercises the whole
// fill-with-calculations pipeline (resolve inputs -> run the form's own JS -> pdftk) on any machine
// with pdftk, and skips cleanly where pdftk is not installed.
const TEMPLATE_1907J = libPath.join(__dirname, 'fixtures', '1907J.pdf');

const pdftkAvailable = () =>
{
	for (const tmpBinary of ['pdftk', 'pdftk-java'])
	{
		try
		{
			const tmpResult = libChildProcess.spawnSync('which', [tmpBinary], { encoding: 'utf8' });
			if (tmpResult.status === 0 && tmpResult.stdout && tmpResult.stdout.trim()) { return tmpBinary; }
		}
		catch (pError) { /* try next */ }
	}
	return null;
};

const dumpFieldValue = (pBinary, pPDFPath, pFieldName) =>
{
	const tmpResult = libChildProcess.spawnSync(pBinary, [pPDFPath, 'dump_data_fields'], { encoding: 'utf8' });
	if (tmpResult.status !== 0) { return null; }
	for (const tmpBlock of tmpResult.stdout.split('---'))
	{
		const tmpName = tmpBlock.match(/FieldName:\s*(.+)/);
		if (tmpName && tmpName[1].trim() === pFieldName)
		{
			const tmpValue = tmpBlock.match(/FieldValue:\s*(.*)/);
			return tmpValue ? tmpValue[1].trim() : '';
		}
	}
	return null;
};

const appearanceText = (pPDFLib, pDocument, pFieldName) =>
{
	const tmpWidget = pDocument.getForm().getField(pFieldName).acroField.getWidgets()[0];
	const tmpStream = pDocument.context.lookup(tmpWidget.getNormalAppearance());
	return Buffer.from(pPDFLib.decodePDFRawStream(tmpStream).decode()).toString('latin1');
};

suite
(
	'PDFFormFiller: restoreRawFieldValues',
	() =>
	{
		test('writes the raw value back and keeps the formatted appearance',
			async function()
			{
				const libPDFLib = require('pdf-lib');
				const tmpDocument = await libPDFLib.PDFDocument.create();
				const tmpPage = tmpDocument.addPage([300, 200]);
				const tmpForm = tmpDocument.getForm();
				const tmpTotal = tmpForm.createTextField('Total');
				tmpTotal.setText('1,129.0');
				tmpTotal.addToPage(tmpPage, { x: 10, y: 10, width: 120, height: 20 });
				const tmpNote = tmpForm.createTextField('Note');
				tmpNote.setText('unchanged');
				tmpNote.addToPage(tmpPage, { x: 10, y: 50, width: 120, height: 20 });

				const tmpTempDir = libFS.mkdtempSync(libPath.join(libOS.tmpdir(), 'mfconv-raw-'));
				const tmpPDFPath = libPath.join(tmpTempDir, 'filled.pdf');
				try
				{
					libFS.writeFileSync(tmpPDFPath, await tmpDocument.save());
					const tmpBefore = await libPDFLib.PDFDocument.load(libFS.readFileSync(tmpPDFPath), { updateMetadata: false });
					const tmpAppearanceBefore = appearanceText(libPDFLib, tmpBefore, 'Total');

					const tmpFiller = new libPDFFormFiller(new libPict(), {}, 'PDFFormFiller');
					const tmpCount = await tmpFiller.restoreRawFieldValues(tmpPDFPath, { 'Total': '1129', 'Missing': '1' });
					libAssert.equal(tmpCount, 1);

					const tmpOut = await libPDFLib.PDFDocument.load(libFS.readFileSync(tmpPDFPath), { updateMetadata: false });
					libAssert.equal(tmpOut.getForm().getTextField('Total').getText(), '1129');
					libAssert.equal(tmpOut.getForm().getTextField('Note').getText(), 'unchanged');
					libAssert.equal(appearanceText(libPDFLib, tmpOut, 'Total'), tmpAppearanceBefore);
				}
				finally
				{
					try { libFS.unlinkSync(tmpPDFPath); } catch (pError) { /* ignore */ }
					try { libFS.rmdirSync(tmpTempDir); } catch (pError) { /* ignore */ }
				}
			});
	}
);

suite
(
	'PDFFormFiller: raw value write-back after formatting',
	() =>
	{
		const fillWithStubs = async (pRestore) =>
		{
			const tmpFable = new libPict();
			tmpFable.addServiceType('PDFFormFiller', libPDFFormFiller);
			tmpFable.addServiceType('ConversionReport', libConversionReport);
			const tmpFiller = tmpFable.instantiateServiceProvider('PDFFormFiller');
			const tmpReporter = tmpFable.instantiateServiceProvider('ConversionReport');

			const tmpManyfest = new libManyfest();
			tmpManyfest.loadManifest(
				{
					Scope: 'Stub',
					Descriptors:
						{
							'Total': { TargetFieldName: 'Total' },
							'Count': { TargetFieldName: 'Count' },
							'When': { TargetFieldName: 'When' }
						}
				});
			const tmpSource = { Total: '1129', Count: '2177', When: '11/30/2026' };
			const tmpCalculator =
				{
					computeAll: async () => ({ Values: {}, DisplayValues: { Total: '1,129.0', Count: '2,177.0', When: '11/30/26' } })
				};

			tmpFiller.writeAndRunPDFTK = () => {};
			const tmpRestoreCalls = [];
			tmpFiller.restoreRawFieldValues = async (pPath, pRawValues) =>
			{
				tmpRestoreCalls.push(pRawValues);
				return pRestore(pRawValues);
			};

			const tmpReport = tmpReporter.newReport('src', __filename, tmpManyfest);
			await tmpFiller.fillPDFWithCalculations(tmpManyfest, tmpSource, __filename, libPath.join(libOS.tmpdir(), 'mfconv-unused.pdf'), tmpReport, tmpReporter, tmpCalculator, { Calculate: true });
			return { Report: tmpReport, RestoreCalls: tmpRestoreCalls };
		};

		test('writes back only plain numbers, leaving formatted dates as stored',
			async function()
			{
				const tmpResult = await fillWithStubs((pRawValues) => Object.keys(pRawValues).length);
				libAssert.deepEqual(tmpResult.RestoreCalls, [ { Total: '1129', Count: '2177' } ]);
				libAssert.equal(tmpResult.Report.Errors.length, 0);
				libAssert.equal(tmpResult.Report.Warnings.length, 0);
			});

		test('a failed write-back is reported as an error',
			async function()
			{
				const tmpResult = await fillWithStubs(() => { throw new Error('boom'); });
				libAssert.equal(tmpResult.Report.Errors.length, 1);
				libAssert.match(tmpResult.Report.Errors[0].Message, /Could not restore raw field values.*boom/);
			});

		test('a partial write-back is reported as a warning',
			async function()
			{
				const tmpResult = await fillWithStubs(() => 1);
				libAssert.equal(tmpResult.Report.Errors.length, 0);
				libAssert.ok(tmpResult.Report.Warnings.some((pWarning) => /Restored raw values for 1 of 2 formatted fields/.test(pWarning.Message)));
			});
	}
);

suite
(
	'PDFFormFiller: fill-with-calculations end-to-end (needs pdftk + the 1907J fixture)',
	() =>
	{
		let _pdftk = null;

		suiteSetup(function()
		{
			_pdftk = pdftkAvailable();
			if (!_pdftk || !libFS.existsSync(TEMPLATE_1907J))
			{
				this.skip();
			}
		});

		test('fills only the inputs; the form computes, formats, and colors E/F/G/H/I like Acrobat',
			async function()
			{
				if (!_pdftk || !libFS.existsSync(TEMPLATE_1907J))
				{
					this.skip();
					return;
				}
				this.timeout(20000);

				const tmpFable = new libPict();
				tmpFable.addServiceType('PDFFormFiller', libPDFFormFiller);
				tmpFable.addServiceType('PDFFormCalculator', libPDFFormCalculator);
				tmpFable.addServiceType('ConversionReport', libConversionReport);

				const tmpFiller = tmpFable.instantiateServiceProvider('PDFFormFiller');
				const tmpCalculator = tmpFable.instantiateServiceProvider('PDFFormCalculator');
				const tmpReporter = tmpFable.instantiateServiceProvider('ConversionReport');

				// Map ONLY the input cells (core 1 weights + the two 1911 Gmm cells); the form's own
				// JavaScript computes E/F/G/H/I from them.
				const tmpManyfest = new libManyfest();
				tmpManyfest.loadManifest(
					{
						Scope: '1907J',
						Descriptors:
							{
								'Aw1': { TargetFieldName: 'A WEIGHT OF CORE in water g_1' },
								'Bw1': { TargetFieldName: 'B WEIGHT OF CORE surface dry g_1' },
								'Cw1': { TargetFieldName: 'C WEIGHT OF CORE  PAN oven dryg_1' },
								'Dw1': { TargetFieldName: 'D WEIGHT OF PAN g_1' },
								'Gmm1a': { TargetFieldName: 'fill_8' },
								'Gmm1b': { TargetFieldName: 'fill_15' },
								'Date1': { TargetFieldName: 'DATE' }
							}
					});
				tmpManyfest.manifest = tmpManyfest.manifest || {};
				tmpManyfest.manifest.SourceRootAddress = 'Data';

				const tmpSource = { Data: { Aw1: '649', Bw1: '1147', Cw1: '1136', Dw1: '7', Gmm1a: '2.422', Gmm1b: '2.422', Date1: '2026-12-14T12:00:00.000Z' } };

				const tmpTempDir = libFS.mkdtempSync(libPath.join(libOS.tmpdir(), 'mfconv-calc-e2e-'));
				const tmpOutputPath = libPath.join(tmpTempDir, 'filled-1907J.pdf');
				const tmpReport = tmpReporter.newReport('src', '1907J.pdf', tmpManyfest);

				try
				{
					await tmpFiller.fillPDFWithCalculations(tmpManyfest, tmpSource, TEMPLATE_1907J, tmpOutputPath, tmpReport, tmpReporter, tmpCalculator, { Calculate: true });
					libAssert.equal(libFS.existsSync(tmpOutputPath), true);

					// Values are computed by the form's calculate scripts and stored raw, as Acrobat stores them,
					// so a viewer's own recalculation can parse them.
					libAssert.equal(dumpFieldValue(_pdftk, tmpOutputPath, 'E DRY WEIGHT OF CORE C  D g_1'), '1129');
					libAssert.equal(dumpFieldValue(_pdftk, tmpOutputPath, 'F VOLUME OF CORE B  A cc_1'), '498');
					libAssert.equal(Number(dumpFieldValue(_pdftk, tmpOutputPath, 'G CORE SPECIFIC GRAVITY E  F_1')).toFixed(3), '2.267');
					libAssert.equal(dumpFieldValue(_pdftk, tmpOutputPath, 'H AVG Gmm VALUE_1'), '2.422');
					libAssert.equal(Number(dumpFieldValue(_pdftk, tmpOutputPath, 'I  CORE COMPACTION G  H 100_1')).toFixed(2), '93.60');

					// The appearances show the format scripts' display strings, exactly as Acrobat draws them.
					const libPDFLib = require('pdf-lib');
					const tmpOutDoc = await libPDFLib.PDFDocument.load(libFS.readFileSync(tmpOutputPath), { updateMetadata: false });
					libAssert.ok(appearanceText(libPDFLib, tmpOutDoc, 'E DRY WEIGHT OF CORE C  D g_1').includes('(1,129.0)'));
					libAssert.ok(appearanceText(libPDFLib, tmpOutDoc, 'F VOLUME OF CORE B  A cc_1').includes('(498.0)'));
					libAssert.ok(appearanceText(libPDFLib, tmpOutDoc, 'I  CORE COMPACTION G  H 100_1').includes('(93.60)'));

					// A date field keeps its formatted display string as its value, as Acrobat stores a typed date.
					libAssert.equal(dumpFieldValue(_pdftk, tmpOutputPath, 'DATE'), '12/14/2026');
					libAssert.equal(tmpReport.Stats.ErrorCount, 0);

					// A viewer re-running the calculations from the stored values after an edit gets numbers, not NaN.
					const tmpModel = await tmpCalculator.extractCalcModel(libFS.readFileSync(tmpOutputPath));
					const tmpRecalc = tmpCalculator.runCalculations(tmpModel, { 'A WEIGHT OF CORE in water g_1': '650' }, {});
					libAssert.ok(!Object.values(tmpRecalc.Values).some((pValue) => /NaN/.test(String(pValue))), `Recalculated values contain NaN: ${JSON.stringify(tmpRecalc.Values)}`);
					libAssert.equal(String(tmpRecalc.Values['E DRY WEIGHT OF CORE C  D g_1']), '1129');
					libAssert.equal(Number(tmpRecalc.Values['G CORE SPECIFIC GRAVITY E  F_1']).toFixed(3), '2.272');
					libAssert.equal(Number(tmpRecalc.Values['I  CORE COMPACTION G  H 100_1']).toFixed(2), '93.81');

					// I is in-spec (93.60 >= 86), so the form's own validate script colors it black --
					// overriding the stale red baked into the template's /DA.
					const tmpIField = tmpOutDoc.getForm().getField('I  CORE COMPACTION G  H 100_1');
					const tmpDAObj = tmpIField.acroField.dict.get(libPDFLib.PDFName.of('DA'));
					const tmpDA = (typeof(tmpDAObj.decodeText) === 'function') ? tmpDAObj.decodeText() : tmpDAObj.asString();
					libAssert.ok(/\b0 g\b/.test(tmpDA), `I /DA should be black (0 g), got: ${tmpDA}`);
					libAssert.ok(!/1 0 0 rg/.test(tmpDA), 'I /DA should no longer be red');
				}
				finally
				{
					try { libFS.unlinkSync(tmpOutputPath); } catch (pError) { /* ignore */ }
					try { libFS.rmdirSync(tmpTempDir); } catch (pError) { /* ignore */ }
				}
			});
	}
);
