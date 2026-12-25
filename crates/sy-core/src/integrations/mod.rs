//! Calls to third-party APIs with an integration's credentials: which account
//! a request uses ([`access`]) and how it is sent ([`upstream`]), and the text
//! that is sent through one ([`message`]).

pub mod access;
pub mod message;
pub mod upstream;
