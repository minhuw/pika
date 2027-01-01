import SwiftUI
import UIKit

/// Pika's warm paper colours, in one place. Values follow `apps/web/src/styles.css` and the iOS
/// drawings: paper page, ink hierarchy, hairline dividers, soft fills, amber/red states, sheets.
struct PikaTheme {
    let paper: Color
    let ink: Color
    let muted: Color
    let subtle: Color
    let faint: Color
    let line: Color
    let fieldBorder: Color
    let softFill: Color
    let softBorder: Color
    let raised: Color
    let logoFill: Color
    let logoBorder: Color
    let accountFill: Color
    let accountBorder: Color
    let accent: Color
    let onAccent: Color
    let amber: Color
    let amberText: Color
    let red: Color
    let redGlyph: Color
    let sheet: Color
    let sheetCard: Color

    static let current = PikaTheme(
        paper: .pika(light: 0xFCFBF8, dark: 0x181816),
        ink: .pika(light: 0x181816, dark: 0xEEEEEA),
        muted: .pika(light: 0x575550, dark: 0xA8A69F),
        subtle: .pika(light: 0x67645E, dark: 0x9D9B94),
        faint: .pika(light: 0x948F85, dark: 0x85837A),
        line: .pika(light: 0xD4D0C6, dark: 0x41413D),
        fieldBorder: .pika(light: 0x948F85, dark: 0x85837A),
        softFill: .pika(light: 0xE9E6DE, dark: 0x4B4B46),
        softBorder: .pika(light: 0x948F85, dark: 0x85837A),
        raised: .pika(light: 0xFFFFFF, dark: 0x252523),
        logoFill: .pika(light: 0xFFFDF8, dark: 0xFFFDF8),
        logoBorder: .pika(light: 0xD4D0C6, dark: 0xFFFDF8),
        accountFill: .pika(light: 0xFFFFFF, dark: 0x2C2C2A),
        accountBorder: .pika(light: 0xE7E4DC, dark: 0x2C2C29),
        accent: .pika(light: 0x111110, dark: 0xFAFAFA),
        onAccent: .pika(light: 0xFFFFFF, dark: 0x0B0B0A),
        amber: .pika(light: 0xB45309, dark: 0xF5B942),
        amberText: .pika(light: 0x8A3E08, dark: 0xFCD378),
        red: .pika(light: 0x991F18, dark: 0xFFB4B4),
        redGlyph: .pika(light: 0xC82C23, dark: 0xF87171),
        sheet: .pika(light: 0xF0EEE7, dark: 0x363633),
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
}
