import SwiftUI
import UIKit

/// Pika's warm paper colours, aligned with `apps/web/src/styles.css` on main (`--color-page`,
/// `--color-sidebar`, `--color-soft`, `--color-line`, `--color-line-strong`, status tokens).
struct PikaTheme {
    let paper: Color
    let sidebar: Color
    let soft: Color
    let ink: Color
    let muted: Color
    let subtle: Color
    let faint: Color
    let line: Color
    let hairline: Color
    let fieldBorder: Color
    let softFill: Color
    let softBorder: Color
    let raised: Color
    let codeFill: Color
    let logoFill: Color
    let logoBorder: Color
    let accountFill: Color
    let accountBorder: Color
    let accent: Color
    let onAccent: Color
    let amber: Color
    let amberText: Color
    let amberSoft: Color
    let blue: Color
    let blueGlyph: Color
    let onBlue: Color
    let green: Color
    let greenGlyph: Color
    let red: Color
    let redGlyph: Color
    let sheet: Color
    let sheetCard: Color

    static let current = PikaTheme(
        paper: .pika(light: 0xFBF8F3, dark: 0x1A1917),
        sidebar: .pika(light: 0xF5F1EA, dark: 0x141312),
        soft: .pika(light: 0xF1EDE5, dark: 0x24221F),
        ink: .pika(light: 0x181816, dark: 0xEEEEEA),
        muted: .pika(light: 0x575550, dark: 0xA8A69F),
        subtle: .pika(light: 0x67645E, dark: 0x9D9B94),
        faint: .pika(light: 0x928E85, dark: 0x6C6A64),
        line: .pika(light: 0xD8D2C5, dark: 0x43403A),
        hairline: .pika(light: 0xE9E4DA, dark: 0x2E2C28),
        fieldBorder: .pika(light: 0x928E85, dark: 0x7A7770),
        softFill: .pika(light: 0xE8E4DA, dark: 0x4A4741),
        softBorder: .pika(light: 0x928E85, dark: 0x7A7770),
        raised: .pika(light: 0xFFFFFF, dark: 0x252523),
        codeFill: .pika(light: 0xEEECE5, dark: 0x21211F),
        logoFill: .pika(light: 0xFFFDF8, dark: 0xFFFDF8),
        logoBorder: .pika(light: 0xD8D2C5, dark: 0xFFFDF8),
        accountFill: .pika(light: 0xFFFFFF, dark: 0x2E2C28),
        accountBorder: .pika(light: 0xE9E4DA, dark: 0x2E2C28),
        accent: .pika(light: 0x111110, dark: 0xFAFAFA),
        onAccent: .pika(light: 0xFFFFFF, dark: 0x0B0B0A),
        amber: .pika(light: 0xB45309, dark: 0xF5B942),
        amberText: .pika(light: 0x8A3E08, dark: 0xFCD378),
        amberSoft: .pikaRGBA(
            light: (217, 145, 22, 0.13),
            dark: (245, 185, 66, 0.16)
        ),
        blue: .pika(light: 0x1D4ED8, dark: 0x93C5FD),
        blueGlyph: .pika(light: 0x2563EB, dark: 0x60A5FA),
        onBlue: .pika(light: 0xFFFFFF, dark: 0x0B0B0A),
        green: .pika(light: 0x11592B, dark: 0x86EFAC),
        greenGlyph: .pika(light: 0x15803D, dark: 0x4ADE80),
        red: .pika(light: 0x991F18, dark: 0xFFB4B4),
        redGlyph: .pika(light: 0xC82C23, dark: 0xF87171),
        sheet: .pika(light: 0xF1EDE5, dark: 0x34312C),
        sheetCard: .pika(light: 0xFFFFFF, dark: 0x252523)
    )
}

private extension Color {
    static func pika(light: UInt32, dark: UInt32) -> Color {
        Color(UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255.0,
                green: CGFloat((hex >> 8) & 0xFF) / 255.0,
                blue: CGFloat(hex & 0xFF) / 255.0,
                alpha: 1.0
            )
        })
    }

    static func pikaRGBA(
        light: (CGFloat, CGFloat, CGFloat, CGFloat),
        dark: (CGFloat, CGFloat, CGFloat, CGFloat)
    ) -> Color {
        Color(UIColor { traits in
            let c = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: c.0 / 255.0, green: c.1 / 255.0, blue: c.2 / 255.0, alpha: c.3)
        })
    }
}
