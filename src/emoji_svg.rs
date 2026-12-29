//! Rebuilds an emoji drawing from the few shapes one needs.
//!
//! Nothing from the input is passed through: the reader accepts plain shapes with
//! flat fills, checks every value, and writes a new document. A script, a link, an
//! external image or a stylesheet has no representation here, so none can survive.

use std::fmt::{self, Write as _};

pub(crate) const MAX_INPUT_BYTES: usize = 64 * 1024;
pub(crate) const MAX_OUTPUT_BYTES: usize = 16 * 1024;
const MAX_SHAPES: usize = 64;
const MAX_DEPTH: usize = 8;
/// Far outside any canvas, and well within what every renderer computes exactly.
const MAX_NUMBER: f64 = 100_000.0;

/// Why a drawing was refused, in English for the model that may redraw it.
#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Refused(String);

impl fmt::Display for Refused {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

type Result<T> = std::result::Result<T, Refused>;

fn refuse<T>(reason: impl Into<String>) -> Result<T> {
    Err(Refused(reason.into()))
}

/// The same drawing, holding only permitted shapes.
pub(crate) fn rebuild(source: &str) -> Result<String> {
    if source.len() > MAX_INPUT_BYTES {
        return refuse("the drawing is too large");
    }
    let mut reader = Reader {
        rest: source.trim_start_matches('\u{feff}'),
    };
    let mut output = String::with_capacity(source.len().min(MAX_OUTPUT_BYTES));
    let mut open: Vec<&str> = Vec::new();
    let mut shapes = 0;
    let mut finished = false;
    while let Some(tag) = reader.tag()? {
        if finished {
            return refuse("only one svg element is allowed");
        }
        match tag {
            Tag::Close(name) => {
                if open.pop() != Some(name) {
                    return refuse(format!("</{}> has no matching start", shown(name)));
                }
                let _ = write!(output, "</{name}>");
                finished = open.is_empty();
            }
            Tag::Open {
                name,
                attributes,
                empty,
            } => {
                let root = open.is_empty();
                if root != (name == "svg") {
                    return refuse(if root {
                        "the document must start with svg".to_owned()
                    } else {
                        "svg cannot be nested".to_owned()
                    });
                }
                let container = matches!(name, "svg" | "g");
                if !container {
                    if !matches!(name, "path" | "circle" | "ellipse" | "rect" | "polygon") {
                        return refuse(format!("the element {} is not allowed", shown(name)));
                    }
                    if !empty {
                        // `<path></path>` is fine, anything inside it is not.
                        match reader.tag()? {
                            Some(Tag::Close(closed)) if closed == name => {}
                            _ => return refuse(format!("{name} must be empty")),
                        }
                    }
                    shapes += 1;
                    if shapes > MAX_SHAPES {
                        return refuse(format!("at most {MAX_SHAPES} shapes are allowed"));
                    }
                }
                write_element(&mut output, name, &attributes)?;
                if !container || empty {
                    output.push_str("/>");
                    finished = root;
                } else {
                    output.push('>');
                    open.push(name);
                    if open.len() > MAX_DEPTH {
                        return refuse("the drawing is nested too deeply");
                    }
                }
            }
        }
        if output.len() > MAX_OUTPUT_BYTES {
            return refuse("the drawing is too detailed");
        }
    }
    if !finished {
        return refuse("the document is incomplete");
    }
    if shapes == 0 {
        return refuse("the drawing is empty");
    }
    Ok(output)
}

fn write_element(output: &mut String, name: &str, attributes: &[(&str, &str)]) -> Result<()> {
    if name == "svg" {
        let Some((_, view)) = attributes.iter().find(|(name, _)| *name == "viewBox") else {
            return refuse("svg needs a viewBox");
        };
        let view = numbers(view)?;
        if view.len() != 4 || view[2] <= 0.0 || view[3] <= 0.0 {
            return refuse("viewBox must be four numbers with a positive size");
        }
        // A stated size keeps the drawing small wherever a stylesheet is missing.
        let _ = write!(
            output,
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"64\" height=\"64\" viewBox=\"{} {} {} {}\"",
            view[0], view[1], view[2], view[3]
        );
    } else {
        let _ = write!(output, "<{name}");
    }
    for (index, (attribute, value)) in attributes.iter().enumerate() {
        if attributes[..index]
            .iter()
            .any(|(seen, _)| seen == attribute)
        {
            return refuse(format!("{} is given twice", shown(attribute)));
        }
        let value = value.trim();
        match (name, *attribute) {
            // The document's own frame is written above.
            ("svg", "xmlns") if value == "http://www.w3.org/2000/svg" => continue,
            ("svg", "viewBox" | "width" | "height" | "version") => continue,
            // Neither changes how a shape is drawn.
            (_, "id") => continue,
            (_, "stroke") if value == "none" => continue,
            (_, "fill") => check_colour(value)?,
            (_, "fill-rule") if matches!(value, "evenodd" | "nonzero") => {}
            ("g" | "path" | "circle" | "ellipse" | "rect" | "polygon", "transform") => {
                check_transform(value)?;
            }
            ("path", "d") => check_path(value)?,
            ("polygon", "points") => {
                let points = numbers(value)?;
                if points.len() < 6 || points.len() % 2 == 1 {
                    return refuse("points must be at least three pairs of numbers");
                }
            }
            ("circle", "cx" | "cy" | "r")
            | ("ellipse", "cx" | "cy" | "rx" | "ry")
            | ("rect", "x" | "y" | "width" | "height" | "rx" | "ry") => {
                if numbers(value)?.len() != 1 {
                    return refuse(format!("{attribute} must be one number without a unit"));
                }
            }
            _ => {
                return refuse(format!(
                    "the attribute {} is not allowed on {name}",
                    shown(attribute)
                ));
            }
        }
        // Every accepted value above is made of letters, digits, spaces and `#(),.+-`.
        let _ = write!(output, " {attribute}=\"");
        for (index, part) in value.split_ascii_whitespace().enumerate() {
            if index > 0 {
                output.push(' ');
            }
            output.push_str(part);
        }
        output.push('"');
    }
    Ok(())
}

/// A name from the input, short and harmless enough to repeat in a message.
fn shown(name: &str) -> String {
    name.chars()
        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | ':'))
        .take(24)
        .collect()
}

fn check_colour(value: &str) -> Result<()> {
    let hex = value.strip_prefix('#').is_some_and(|digits| {
        matches!(digits.len(), 3 | 6) && digits.bytes().all(|digit| digit.is_ascii_hexdigit())
    });
    let named = (3..=20).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphabetic());
    if hex || named {
        Ok(())
    } else {
        refuse("fill must be a flat colour such as #1a2b3c or none")
    }
}

fn check_transform(value: &str) -> Result<()> {
    let mut rest = value.trim();
    if rest.is_empty() {
        return refuse("transform is empty");
    }
    while !rest.is_empty() {
        let part = rest.split_once('(').and_then(|(name, after)| {
            let (arguments, after) = after.split_once(')')?;
            Some((name.trim(), arguments, after))
        });
        let Some((name, arguments, after)) = part else {
            return refuse("transform is not valid");
        };
        let count = numbers(arguments)?.len();
        if !match name {
            "translate" | "scale" => matches!(count, 1 | 2),
            "rotate" => matches!(count, 1 | 3),
            "skewX" | "skewY" => count == 1,
            "matrix" => count == 6,
            _ => false,
        } {
            return refuse("transform is not valid");
        }
        rest = after.trim_start_matches(|c: char| c == ',' || c.is_ascii_whitespace());
    }
    Ok(())
}

/// Takes one number from the front, in SVG's own compact notation (`-.5.5` is two).
fn number(rest: &str) -> Option<(f64, &str)> {
    let bytes = rest.as_bytes();
    let digits = |mut at: usize| {
        while bytes.get(at).is_some_and(u8::is_ascii_digit) {
            at += 1;
        }
        at
    };
    let start = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    let mut end = digits(start);
    let mut found = end > start;
    if bytes.get(end) == Some(&b'.') {
        let after = digits(end + 1);
        found |= after > end + 1;
        end = after;
    }
    if !found {
        return None;
    }
    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let sign = end + 1 + usize::from(matches!(bytes.get(end + 1), Some(b'+' | b'-')));
        let after = digits(sign);
        if after > sign {
            end = after;
        }
    }
    let value = rest[..end].parse::<f64>().ok()?;
    (value.abs() <= MAX_NUMBER).then_some((value, &rest[end..]))
}

fn separators(rest: &str) -> &str {
    rest.trim_start_matches(|c: char| c == ',' || c.is_ascii_whitespace())
}

fn numbers(value: &str) -> Result<Vec<f64>> {
    let mut rest = value.trim();
    let mut found = Vec::new();
    while !rest.is_empty() {
        let Some((value, after)) = number(rest) else {
            return refuse("a number is not valid");
        };
        found.push(value);
        rest = separators(after);
    }
    Ok(found)
}

fn check_path(value: &str) -> Result<()> {
    let mut rest = value.trim();
    if !rest.starts_with(['M', 'm']) {
        return refuse("a path must start with M");
    }
    while let Some(command) = rest.chars().next() {
        let arguments: &[bool] = match command.to_ascii_uppercase() {
            'Z' => &[],
            'H' | 'V' => &[false],
            'M' | 'L' | 'T' => &[false; 2],
            'S' | 'Q' => &[false; 4],
            'C' => &[false; 6],
            // The two flags may stand without a separator: `a1 1 0 013 4`.
            'A' => &[false, false, false, true, true, false, false],
            _ => return refuse("a path holds an unknown command"),
        };
        rest = separators(&rest[1..]);
        if arguments.is_empty() {
            continue;
        }
        let mut complete = false;
        loop {
            // Repeated argument groups may omit the command letter.
            if complete && !rest.starts_with(|c: char| c.is_ascii_digit() || "+-.".contains(c)) {
                break;
            }
            for flag in arguments {
                rest = if *flag {
                    rest.strip_prefix(['0', '1'])
                } else {
                    number(rest).map(|(_, after)| after)
                }
                .map(separators)
                .ok_or_else(|| Refused(format!("{command} in a path has a wrong number")))?;
            }
            complete = true;
        }
    }
    Ok(())
}

enum Tag<'a> {
    Open {
        name: &'a str,
        attributes: Vec<(&'a str, &'a str)>,
        empty: bool,
    },
    Close(&'a str),
}

struct Reader<'a> {
    rest: &'a str,
}

impl<'a> Reader<'a> {
    /// The next tag. Comments and the XML declaration are skipped, text is refused.
    fn tag(&mut self) -> Result<Option<Tag<'a>>> {
        loop {
            self.space();
            if self.rest.is_empty() {
                return Ok(None);
            }
            let skipped = [("<!--", "-->"), ("<?xml", "?>")]
                .into_iter()
                .find(|(start, _)| self.rest.starts_with(start));
            let Some((_, end)) = skipped else { break };
            let Some((_, after)) = self.rest.split_once(end) else {
                return refuse("the document is incomplete");
            };
            self.rest = after;
        }
        if !self.take("<") {
            return refuse("text is not allowed");
        }
        if self.take("/") {
            let name = self.name()?;
            self.space();
            return if self.take(">") {
                Ok(Some(Tag::Close(name)))
            } else {
                refuse("a tag is not valid")
            };
        }
        let name = self.name()?;
        let mut attributes = Vec::new();
        loop {
            let before = self.rest.len();
            self.space();
            if self.take("/>") {
                return Ok(Some(Tag::Open {
                    name,
                    attributes,
                    empty: true,
                }));
            }
            if self.take(">") {
                return Ok(Some(Tag::Open {
                    name,
                    attributes,
                    empty: false,
                }));
            }
            if before == self.rest.len() || attributes.len() > 16 {
                return refuse("a tag is not valid");
            }
            let attribute = self.name()?;
            self.space();
            if !self.take("=") {
                return refuse("an attribute has no value");
            }
            self.space();
            let quote = match self.rest.chars().next() {
                Some(quote @ ('"' | '\'')) => quote,
                _ => return refuse("an attribute value has no quotes"),
            };
            let Some((value, after)) = self.rest[1..].split_once(quote) else {
                return refuse("the document is incomplete");
            };
            self.rest = after;
            attributes.push((attribute, value));
        }
    }

    fn space(&mut self) {
        self.rest = self
            .rest
            .trim_start_matches(|c: char| c.is_ascii_whitespace());
    }

    fn take(&mut self, expected: &str) -> bool {
        match self.rest.strip_prefix(expected) {
            Some(after) => {
                self.rest = after;
                true
            }
            None => false,
        }
    }

    fn name(&mut self) -> Result<&'a str> {
        let end = self
            .rest
            .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')))
            .unwrap_or(self.rest.len());
        let (name, after) = self.rest.split_at(end);
        if name.is_empty() {
            return refuse("a tag is not valid");
        }
        self.rest = after;
        Ok(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drawing(inside: &str) -> String {
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">{inside}</svg>"#)
    }

    #[test]
    fn keeps_plain_shapes_and_always_states_a_small_size() {
        let source = r##"<?xml version="1.0"?><!-- logo -->
            <svg viewBox='0 0 64 64' width="4000" height="4000" version="1.1" xmlns="http://www.w3.org/2000/svg">
              <g id="hull" transform="translate(2, 3) rotate(-4)" fill="#1a2b3c">
                <path fill-rule="evenodd" d="M1 2h3v-.5.5l4,5 6 7c1 2 3 4 5 6s1 2 3 4q1 2 3 4t1 1a5 5 0 013 4z"></path>
              </g>
              <circle cx="3" cy="4.5" r="2" fill="white" stroke="none"/>
              <ellipse cx="3" cy="4" rx="2" ry="1e1"/><rect x="1" y="2" width="3" height="4" rx="1"/>
              <polygon points="0,0 4,4 8,0"/>
            </svg>"##;
        let rebuilt = rebuild(source).unwrap();
        assert_eq!(
            rebuilt,
            concat!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">"##,
                r##"<g transform="translate(2, 3) rotate(-4)" fill="#1a2b3c">"##,
                r##"<path fill-rule="evenodd" d="M1 2h3v-.5.5l4,5 6 7c1 2 3 4 5 6s1 2 3 4q1 2 3 4t1 1a5 5 0 013 4z"/></g>"##,
                r##"<circle cx="3" cy="4.5" r="2" fill="white"/><ellipse cx="3" cy="4" rx="2" ry="1e1"/>"##,
                r##"<rect x="1" y="2" width="3" height="4" rx="1"/><polygon points="0,0 4,4 8,0"/></svg>"##
            )
        );
        // The result is its own fixed point.
        assert_eq!(rebuild(&rebuilt).unwrap(), rebuilt);
    }

    #[test]
    fn refuses_everything_that_is_not_a_flat_shape() {
        let shape = r##"<path d="M0 0h1z" fill="#000"/>"##;
        for inside in [
            "<script>alert(1)</script>",
            r#"<image href="https://example.com/a.png"/>"#,
            r##"<use href="#a"/>"##,
            r#"<foreignObject><p>hi</p></foreignObject>"#,
            r#"<style>path{fill:red}</style>"#,
            r#"<a href="javascript:alert(1)"><path d="M0 0h1z"/></a>"#,
            r#"<text>Hei</text>"#,
            r#"<title>Hei</title>"#,
            r#"<animate attributeName="x"/>"#,
            r#"<path d="M0 0h1z" onload="alert(1)"/>"#,
            r#"<path d="M0 0h1z" style="fill:url(https://example.com)"/>"#,
            r#"<path d="M0 0h1z" fill="url(#gradient)"/>"#,
            r#"<path d="M0 0h1z" fill="&#x23;000"/>"#,
            r##"<path d="M0 0h1z" stroke="#000"/>"##,
            r#"<path d="M0 0h1z" xlink:href="a"/>"#,
            r#"<path d="M0 0h1z" d="M1 1h1z"/>"#,
            r#"<path d="M0 0h1z">x</path>"#,
            r#"<path d="L0 0"/>"#,
            r#"<path d="M0"/>"#,
            r#"<path d="M0 0 X 3"/>"#,
            r#"<path d="M0 0 a5 5 0 2 0 3 4"/>"#,
            r#"<path d="M0 0h1z" transform="url(1)"/>"#,
            r#"<path d="M0 0h1z" transform="scale(1e9)"/>"#,
            r#"<circle r="10%"/>"#,
            r#"<circle d="M0 0"/>"#,
            r#"<svg viewBox="0 0 1 1"/>"#,
            "<![CDATA[x]]>",
            "&lt;",
            "",
            "<g/>",
        ] {
            assert!(rebuild(&drawing(inside)).is_err(), "{inside}");
        }
        for source in [
            "",
            "Here is your emoji",
            shape,
            r##"<svg viewBox="0 0 64 64"><path d="M0 0h1z"/>"##,
            r##"<svg viewBox="0 0 64 64"><path d="M0 0h1z"/></g></svg>"##,
            r##"<svg><path d="M0 0h1z"/></svg>"##,
            r##"<svg viewBox="0 0 0 64"><path d="M0 0h1z"/></svg>"##,
            r##"<svg viewBox="0 0 64"><path d="M0 0h1z"/></svg>"##,
            r##"<svg viewBox="0 0 64 64" onload="alert(1)"><path d="M0 0h1z"/></svg>"##,
            r##"<!DOCTYPE svg [<!ENTITY a "b">]><svg viewBox="0 0 64 64"><path d="M0 0h1z"/></svg>"##,
        ] {
            assert!(rebuild(source).is_err(), "{source}");
        }
        assert!(rebuild(&(drawing(shape) + &drawing(shape))).is_err());
        assert!(rebuild(&drawing(&shape.repeat(MAX_SHAPES))).is_ok());
        assert!(rebuild(&drawing(&shape.repeat(MAX_SHAPES + 1))).is_err());
        assert!(rebuild(&drawing(&("<g>".repeat(9) + shape + &"</g>".repeat(9)))).is_err());
        let long = format!(r#"<path d="M0 0{}z"/>"#, "h1".repeat(MAX_OUTPUT_BYTES));
        assert!(rebuild(&drawing(&long)).is_err());
    }
}
