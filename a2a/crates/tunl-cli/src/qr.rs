use qrcode::{Color, QrCode};

pub fn render_terminal_qr(data: &str) -> Result<String, String> {
    let code = QrCode::new(data.as_bytes()).map_err(|e| format!("QR encode error: {e}"))?;
    let width = code.width();
    let colors = code.to_colors();

    let is_dark = |x: isize, y: isize| -> bool {
        if x < 0 || y < 0 || x >= width as isize || y >= width as isize {
            false
        } else {
            colors[(y as usize) * width + (x as usize)] == Color::Dark
        }
    };

    let mut out = String::new();
    let quiet: isize = 2;
    let min = -quiet;
    let max = width as isize + quiet;
    let mut y = min;
    while y < max {
        for x in min..max {
            let top = is_dark(x, y);
            let bot = if y + 1 < max { is_dark(x, y + 1) } else { false };
            out.push(match (top, bot) {
                (true, true) => ' ',
                (true, false) => '▄',
                (false, true) => '▀',
                (false, false) => '█',
            });
        }
        out.push('\n');
        y += 2;
    }
    Ok(out)
}
