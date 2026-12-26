import { useRef, useState, type JSX } from 'react';
import { Platform } from 'react-native';
import { Button, HStack, Input, InputField, Label, Switch, Text, ToggleGroup, ToggleGroupItem, VStack } from '@tallyui/components';
import { mintUuid, PAPER_COLUMNS, SYSTEM_PRINTER_ID, type EscPosCodePageName, type PrinterProfile, type ReceiptPaper } from '@tallyui/pos';
import {
  bluetoothAddress, bluetoothSupported, chooseBluetoothPrinter, isBluetoothAddress, rememberBluetoothPrinter, type BluetoothPrinterDevice,
} from './bluetooth-printer';
import {
  codePageLabel, PRINTER_CODE_PAGES, printerCodePage,
  connectionLabel, DEFAULT_PRINTER_PORT, loadPrinterProfiles, loadTemplatePrinters, PRINTER_CONNECTIONS, PRINTER_VENDORS, printerPaper,
  printerSummary, removePrinterProfile, savePrinterProfile, saveTemplatePrinter, type SavedPrinterConnection,
  type SavedPrinterVendor, vendorLabel,
} from './printer-profiles';
import { printedOn, printTestTo } from './receipt-printer';
import { RECEIPT_TEMPLATES, templatePrinterLabel, templateTitle } from './receipt-templates';
import { chooseUsbPrinter, directSinkFor, isUsbAddress, usbAddress, usbSupported, usbVendor } from './usb-printer';
import { useAppT } from './use-app-t';

/** Settings › Printing keeps printer profiles and receipt template routing on this device. The browser chooses USB printers, and direct printers offer a Test print. */
export function PrinterSettings(): JSX.Element {
  const t = useAppT();
  const [printers, setPrinters] = useState(() => loadPrinterProfiles());
  // Each receipt template's printer on this device (template id to printer id); a template with no entry is Auto.
  const [routing, setRouting] = useState(() => loadTemplatePrinters());
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<PrinterProfile | null>(null);
  const [name, setName] = useState('');
  const [connection, setConnection] = useState<SavedPrinterConnection>('network');
  const [vendor, setVendor] = useState<SavedPrinterVendor>('epson');
  const [usbMake, setUsbMake] = useState<SavedPrinterVendor>('generic');
  const [bluetoothMake, setBluetoothMake] = useState<SavedPrinterVendor>('generic');
  // Each printer's Test print: busy while it runs, then its status line.
  const [tests, setTests] = useState<Record<string, { busy: boolean; text?: string }>>({});
  const testing = useRef(new Set<string>());
  const [address, setAddress] = useState('');
  const [usbKey, setUsbKey] = useState<string>();
  const [chosenName, setChosenName] = useState<string>();
  const [bluetoothKey, setBluetoothKey] = useState<string>();
  const [bluetoothDevice, setBluetoothDevice] = useState<BluetoothPrinterDevice>();
  const [port, setPort] = useState(String(DEFAULT_PRINTER_PORT));
  const [codePage, setCodePage] = useState<EscPosCodePageName>('cp437');
  const webUsb = connection === 'usb' && usbKey !== undefined;
  const webBluetooth = connection === 'bluetooth' && bluetoothKey !== undefined;
  const make = webUsb ? usbMake : webBluetooth ? bluetoothMake : vendor;
  const setMake = webUsb ? setUsbMake : webBluetooth ? setBluetoothMake : setVendor;
  const showVendor = connection === 'network' || webUsb || webBluetooth;
  const showCodePage = webUsb || webBluetooth || (connection === 'network' && (vendor === 'epson' || vendor === 'star'));
  // Native has no drawing (and no print path yet).
  const showReceiptAsImage = showCodePage && Platform.OS === 'web';
  const [paper, setPaper] = useState<ReceiptPaper>('80mm');
  const [receiptAsImage, setReceiptAsImage] = useState(false);
  function openForm(profile?: PrinterProfile) {
    setEditing(profile ?? null);
    setName(profile?.name ?? '');
    setConnection((profile?.connectionType as SavedPrinterConnection) ?? 'network');
    setVendor(profile ? profile.vendor ?? 'generic' : 'epson');
    setUsbMake(profile?.vendor ?? 'generic');
    setBluetoothMake(profile?.vendor ?? 'generic');
    setBluetoothKey(profile?.connectionType === 'bluetooth' && isBluetoothAddress(profile.address) ? profile.address : undefined);
    setBluetoothDevice(undefined);
    setAddress(profile?.connectionType === 'network' ? profile.address ?? '' : '');
    setUsbKey(profile?.connectionType === 'usb' && isUsbAddress(profile.address) ? profile.address : undefined);
    setChosenName(undefined);
    setPort(String(profile?.port ?? DEFAULT_PRINTER_PORT));
    setCodePage(profile ? printerCodePage(profile) : 'cp437');
    setPaper(profile ? printerPaper(profile) : '80mm');
    setReceiptAsImage(profile?.receiptAsImage ?? false);
    setFormOpen(true);
  }
  async function testPrint(profile: PrinterProfile) {
    // `busy` disables the button only from the next render: a double tap lands before it.
    if (testing.current.has(profile.id)) return;
    testing.current.add(profile.id);
    setTests((all) => ({ ...all, [profile.id]: { busy: true } }));
    const failure = await printTestTo(profile, t);
    testing.current.delete(profile.id);
    setTests((all) => ({ ...all, [profile.id]: { busy: false, text: failure ?? printedOn(profile.name, t) } }));
  }
  function save() {
    const portNumber = Number(port);
    const id = editing?.id ?? mintUuid();
    savePrinterProfile({
      ...editing,
      id,
      name: name.trim(),
      connectionType: connection,
      vendor: showVendor ? make : undefined,
      address: connection === 'usb'
        ? usbKey ?? (editing?.connectionType === 'usb' ? editing.address : undefined)
        : connection === 'bluetooth'
          ? bluetoothKey ?? (editing?.connectionType === 'bluetooth' ? editing.address : undefined)
          : address.trim() || undefined,
      port: connection === 'network'
        ? (Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535 ? portNumber : DEFAULT_PRINTER_PORT) : undefined,
      ...(showCodePage && { codePage }),
      ...(showReceiptAsImage && { receiptAsImage }),
      columns: PAPER_COLUMNS[paper],
    });
    if (connection === 'bluetooth' && bluetoothDevice) rememberBluetoothPrinter(id, bluetoothDevice);
    setPrinters(loadPrinterProfiles());
    // A test page's line is about the printer as it was; an edit clears it.
    setTests(({ [id]: _, ...rest }) => rest);
    setFormOpen(false);
  }
  return <>
    <Label>{t('vendurepos.settings_printers.title')}</Label>
    <Text>{t('vendurepos.settings_printers.help')}</Text>
    {printers.length === 0 && <Text testID="printers-empty">{t('vendurepos.settings_printers.empty')}</Text>}
    {printers.map((profile) => <VStack key={profile.id} testID="printer-row" space="sm">
      <Text testID="printer-name-text">{profile.name}</Text>
      <Text testID="printer-summary">{printerSummary(profile, t)}</Text>
      <HStack space="sm">
        <Button testID="printer-edit" variant="outline" onPress={() => openForm(profile)}><Text>{t('vendurepos.settings_printers.edit')}</Text></Button>
        <Button testID="printer-remove" variant="outline" onPress={() => {
          removePrinterProfile(profile.id);
          setPrinters(loadPrinterProfiles());
        }}><Text>{t('vendurepos.settings_printers.remove')}</Text></Button>
        {/* Native has no print path yet, as with the receipts' Print button. */}
        {Platform.OS === 'web' && directSinkFor(profile) !== null &&
          <Button testID="printer-test" variant="outline" disabled={tests[profile.id]?.busy === true}
            onPress={() => void testPrint(profile)}><Text>{t('vendurepos.settings_printers.test_print')}</Text></Button>}
      </HStack>
      {tests[profile.id]?.text !== undefined && <Text testID="printer-test-status">{tests[profile.id].text}</Text>}
    </VStack>)}
    {!formOpen ? <Button testID="printer-add" onPress={() => openForm()}><Text>{t('vendurepos.settings_printers.add')}</Text></Button> :
      <VStack testID="printer-form" space="sm">
        <Label nativeID="printer-name-label">{t('vendurepos.settings_printers.name')}</Label>
        <Input><InputField testID="printer-name" accessibilityLabelledBy="printer-name-label"
          maxLength={40} value={name} onChangeText={setName} /></Input>
        <Text>{t('vendurepos.settings_printers.connection')}</Text>
        <ToggleGroup testID="printer-connection" type="single" accessibilityLabel={t('vendurepos.settings_printers.connection')} value={connection}
          onValueChange={(value) => { if (value !== '') setConnection(value as SavedPrinterConnection); }}>
          {PRINTER_CONNECTIONS.map((item) => <ToggleGroupItem key={item.value} value={item.value}
            testID={`printer-connection-${item.value}`} accessibilityLabel={connectionLabel(item.value, t)}
            className={connection === item.value ? 'bg-secondary' : undefined}><Text>{connectionLabel(item.value, t)}</Text></ToggleGroupItem>)}
        </ToggleGroup>
        {showVendor && <>
          <Text>{t('vendurepos.settings_printers.make')}</Text>
          <ToggleGroup testID="printer-vendor" type="single" accessibilityLabel={t('vendurepos.settings_printers.make')} value={make}
            onValueChange={(value) => { if (value !== '') setMake(value as SavedPrinterVendor); }}>
            {PRINTER_VENDORS.map((item) => <ToggleGroupItem key={item.value} value={item.value}
              testID={`printer-vendor-${item.value}`} accessibilityLabel={vendorLabel(item.value, t)}
              className={make === item.value ? 'bg-secondary' : undefined}><Text>{vendorLabel(item.value, t)}</Text></ToggleGroupItem>)}
          </ToggleGroup>
        </>}
        {connection === 'network' && <>
          <Label nativeID="printer-address-label">{t('vendurepos.settings_printers.address_network')}</Label>
          <Input><InputField testID="printer-address" accessibilityLabelledBy="printer-address-label"
            autoCapitalize="none" autoCorrect={false} value={address} onChangeText={setAddress} /></Input>
        </>}
        {connection === 'bluetooth' && (bluetoothSupported() ? <>
          <Button testID="printer-bluetooth-find" variant="outline" onPress={async () => {
            const device = await chooseBluetoothPrinter();
            if (!device) return;
            const key = bluetoothAddress(device);
            if (key !== bluetoothKey) setBluetoothMake('generic');
            setBluetoothKey(key);
            setBluetoothDevice(device);
            if (name.trim() === '' && device.name) setName(device.name.slice(0, 40));
          }}><Text>{t('vendurepos.settings_printers.usb_find')}</Text></Button>
          <Text testID="printer-bluetooth-status">{bluetoothDevice
            ? t('vendurepos.settings_printers.usb_chosen', { name: bluetoothDevice.name || t('vendurepos.settings_printers.bluetooth_unnamed') })
            : webBluetooth ? t('vendurepos.settings_printers.usb_saved') : t('vendurepos.settings_printers.usb_none')}</Text>
          <Text testID="printer-bluetooth-help">{t('vendurepos.settings_printers.bluetooth_help')}</Text>
        </> : <Text testID="printer-bluetooth-unsupported">{t('vendurepos.settings_printers.bluetooth_unsupported')}</Text>)}
        {connection === 'usb' && (usbSupported() ? <>
          <Button testID="printer-usb-find" variant="outline" onPress={async () => {
            const device = await chooseUsbPrinter();
            if (!device) return;
            if (usbAddress(device) !== usbKey) setUsbMake(usbVendor(device));
            setUsbKey(usbAddress(device));
            setChosenName(device.productName ?? '');
            if (name.trim() === '' && device.productName) setName(device.productName.slice(0, 40));
          }}><Text>{t('vendurepos.settings_printers.usb_find')}</Text></Button>
          <Text testID="printer-usb-status">{chosenName !== undefined
            ? t('vendurepos.settings_printers.usb_chosen', { name: chosenName || t('vendurepos.settings_printers.usb_unnamed') })
            : webUsb ? t('vendurepos.settings_printers.usb_saved') : t('vendurepos.settings_printers.usb_none')}</Text>
        </> : <Text testID="printer-usb-unsupported">{t('vendurepos.settings_printers.usb_unsupported')}</Text>)}
        {connection === 'network' && <>
          <Label nativeID="printer-port-label">{t('vendurepos.settings_printers.port')}</Label>
          <Input><InputField testID="printer-port" accessibilityLabelledBy="printer-port-label"
            keyboardType="number-pad" value={port} onChangeText={setPort} /></Input>
        </>}
        {showCodePage && <>
          <Text>{t('vendurepos.settings_printers.code_page')}</Text>
          <ToggleGroup testID="printer-code-page" type="single" className="flex-wrap"
            accessibilityLabel={t('vendurepos.settings_printers.code_page')} value={codePage}
            onValueChange={(value) => { if (value !== '') setCodePage(value as EscPosCodePageName); }}>
            {PRINTER_CODE_PAGES.map((item) => <ToggleGroupItem key={item.value} value={item.value}
              testID={`printer-code-page-${item.value}`} accessibilityLabel={codePageLabel(item.value, t)}
              className={codePage === item.value ? 'bg-secondary' : undefined}><Text>{codePageLabel(item.value, t)}</Text></ToggleGroupItem>)}
          </ToggleGroup>
          <Text>{t('vendurepos.settings_printers.code_page_help')}</Text>
        </>}
        <Text>{t('vendurepos.settings_printers.paper')}</Text>
        <ToggleGroup testID="printer-paper" type="single" accessibilityLabel={t('vendurepos.settings_printers.paper')} value={paper}
          onValueChange={(value) => { if (value !== '') setPaper(value as ReceiptPaper); }}>
          {(['58mm', '80mm'] as const).map((item) => <ToggleGroupItem key={item} value={item}
            testID={`printer-paper-${item}`} accessibilityLabel={item === '58mm' ? t('vendurepos.settings_printers.paper_narrow') : t('vendurepos.settings_printers.paper_wide')}
            className={paper === item ? 'bg-secondary' : undefined}><Text>{item === '58mm' ? t('vendurepos.settings_printers.paper_narrow') : t('vendurepos.settings_printers.paper_wide')}</Text></ToggleGroupItem>)}
        </ToggleGroup>
        {showReceiptAsImage && <HStack space="sm" className="items-center justify-between">
          <VStack className="min-w-0 flex-1">
            <Text>{t('vendurepos.settings_printers.receipt_as_image')}</Text>
            <Text testID="printer-receipt-image-help" className="text-muted-foreground text-xs">{t('vendurepos.settings_printers.receipt_as_image_help')}</Text>
          </VStack>
          <Switch testID="printer-receipt-image" accessibilityLabel={t('vendurepos.settings_printers.receipt_as_image')}
            checked={receiptAsImage} onCheckedChange={setReceiptAsImage} />
        </HStack>}
        <Button testID="printer-save" disabled={name.trim() === ''} onPress={save}><Text>{t('vendurepos.settings_printers.save')}</Text></Button>
        <Button testID="printer-cancel" variant="outline" onPress={() => setFormOpen(false)}><Text>{t('vendurepos.settings_printers.cancel')}</Text></Button>
        {connection === 'network' && vendor === 'generic' && <Text testID="printer-vendor-help">
          {t('vendurepos.settings_printers.vendor_help')}</Text>}
      </VStack>}
    <VStack testID="receipt-templates" space="sm">
      <Label>{t('vendurepos.settings_receipt_templates.title')}</Label>
      <Text>{t('vendurepos.settings_receipt_templates.help')}</Text>
      {RECEIPT_TEMPLATES.map((template) => {
        const { id } = template;
        // Auto, each printer the app reaches directly, then the dialog. Standard always prints through the dialog.
        const items = [{ value: 'auto', label: t('vendurepos.settings_receipt_templates.auto') },
          ...printers.filter((profile) => directSinkFor(profile) !== null).map((profile) => ({ value: profile.id, label: profile.name })),
          { value: SYSTEM_PRINTER_ID, label: t('vendurepos.settings_receipt_templates.print_dialog') }];
        // A choice for a removed printer reads as Auto, as its label does.
        const selected = items.some((item) => item.value === routing[id]) ? routing[id] : 'auto';
        return <HStack key={id} testID={`template-row-${id}`} space="sm" className="flex-wrap items-center">
          <Text testID={`template-row-${id}-title`} className="flex-1">{templateTitle(template, t)}</Text>
          <Text testID={`template-row-${id}-type`}>{template.engine === 'html' ? t('vendurepos.settings_receipt_templates.type_html') : template.paper === '58mm' ? t('vendurepos.settings_receipt_templates.type_thermal_narrow') : t('vendurepos.settings_receipt_templates.type_thermal_wide')}</Text>
          <Text testID={`template-row-${id}-printer`}>{templatePrinterLabel(template, printers, routing, t)}</Text>
          {template.engine === 'thermal' &&
            <ToggleGroup testID={`template-printer-${id}`} type="single" accessibilityLabel={t('vendurepos.settings_receipt_templates.printer', { title: templateTitle(template, t) })} value={selected}
              onValueChange={(value) => {
                if (value === '') return;
                saveTemplatePrinter(id, value === 'auto' ? null : value);
                setRouting(loadTemplatePrinters());
              }}>
              {items.map((item) => <ToggleGroupItem key={item.value} value={item.value}
                testID={`template-printer-${id}-${item.value}`} accessibilityLabel={item.label}
                className={selected === item.value ? 'bg-secondary' : undefined}><Text>{item.label}</Text></ToggleGroupItem>)}
            </ToggleGroup>}
        </HStack>;
      })}
    </VStack>
    <Text>{t('vendurepos.settings_receipt_templates.footer')}</Text>
  </>;
}
