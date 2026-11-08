use std::io::{self, ErrorKind, Read, Write};

fn run() -> io::Result<()> {
    // One process owns one world; no RPC, sockets or network access are used.
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    loop {
        let mut first = [0u8; 1];
        if input.read(&mut first)? == 0 {
            return Ok(());
        }
        let mut len = [0u8; 4];
        len[0] = first[0];
        input.read_exact(&mut len[1..])?;
        let size = u32::from_le_bytes(len) as usize;
        if size > 16 * 1024 * 1024 {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                "frame exceeds 16 MiB",
            ));
        }
        let mut request = vec![0; size];
        input.read_exact(&mut request)?;
        let response = colibri_env_engine::request(&request);
        output.write_all(&(response.len() as u32).to_le_bytes())?;
        output.write_all(&response)?;
        output.flush()?;
    }
}

fn main() -> io::Result<()> {
    run()
}
