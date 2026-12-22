//! Commands for whoever runs the server. (In Docker: docker exec nadebook nadebook <command>.)
//!
//!   nadebook user add <name> [admin|publisher|contributor]   invitation (default contributor): prints a sign-up link
//!   nadebook user list
//!   nadebook user role <name> <role>
//!   nadebook user link <name>                                 a new sign-up link, e.g. for a forgotten password
//!   nadebook user remove <name>
//!   nadebook name [<name> | --clear]                          this server's name, in the site's title
use crate::{config, crosshair, js::{self, Fail, refuse}, users::{self, ROLES}};
use serde_json::json;

pub const USAGE: &str = "nadebook                 run the server
nadebook user add <name> [admin|publisher|contributor] | list | role <name> <role> | link <name> | remove <name>
nadebook name [<name> | --clear]";

fn show_link(who: &str, token: &str) {
    println!("Sign-up link for {who} (valid 7 days, works once):\n\n  {}\n", config::link(token));
    if config::public_url().is_none() {
        println!("Set NADEBOOK_URL to have the site address filled in.\n");
    }
}

pub fn user(args: &[String]) -> Result<(), Fail> {
    let (cmd, mut rest) = args.split_first().map_or(("", &[][..]), |(c, r)| (c.as_str(), r));
    let role = rest.last().filter(|r| rest.len() > 1 && ROLES.contains(&r.as_str())).cloned();
    if role.is_some() {
        rest = &rest[..rest.len() - 1];
    }
    let name = rest.join(" ").trim().to_string();
    let no_such = || refuse(404, format!("No user called \"{name}\"."));
    match (cmd, name.is_empty(), role) {
        ("add", false, role) => {
            let role = role.unwrap_or_else(|| "contributor".into());
            let (_, token) = users::invite(&role, Some(&name), "")?;
            println!("Invited {name} ({role}). They can choose another name.");
            show_link(&name, &token);
        }
        ("list", ..) => {
            let s = users::load()?;
            if s.users.is_empty() && s.invites.is_empty() {
                println!("No users yet: nadebook user add <name> admin");
            }
            for u in &s.users {
                println!("{:<20} {:<12} {} app key(s)", u.name, u.role, u.keys.len());
            }
            for i in &s.invites {
                println!("{:<20} {:<12} invited, not signed up yet", i.label(), i.role);
            }
        }
        ("role", false, Some(role)) => {
            let name = users::update(|s| {
                let id = s.find(&name).ok_or_else(no_such)?.id.clone();
                if role != "admin" && s.is_last_admin(&id) {
                    return Err(refuse(400, "There has to be at least one admin."));
                }
                let u = s.find_mut(&name).ok_or_else(no_such)?;
                u.role = role.clone();
                Ok(u.name.clone())
            })?;
            println!("{name} is now {role}.");
        }
        ("link", false, _) => {
            let (name, token) = users::update(|s| {
                if let Some(i) = s.invite_for(&name) {
                    return Ok((i.label().to_string(), i.set_link()));
                }
                let u = s.find_mut(&name).ok_or_else(no_such)?;
                Ok((u.name.clone(), u.set_link()))
            })?;
            show_link(&name, &token);
        }
        ("remove", false, _) => {
            let name = users::update(|s| {
                if s.remove_invite(&name) {
                    return Ok(None);
                }
                let who = s.find(&name).ok_or_else(no_such)?.clone();
                s.users.retain(|u| u.id != who.id);
                Ok(Some(who))
            })?;
            match name {
                Some(u) => {
                    crate::lineups::keep_name(&u)?;
                    println!("Removed {}: they can't sign in, and their app keys no longer work.", u.name);
                }
                None => println!("Removed the invitation."),
            }
        }
        _ => println!("{USAGE}"),
    }
    Ok(())
}

pub fn name(args: &[String]) -> Result<(), Fail> {
    if let Some(n) = config::env_name() {
        println!("NADEBOOK_NAME is set (\"{n}\"), so that is the name the site shows.");
    }
    if args.is_empty() {
        let stored = js::text(crosshair::read_conf()?.get("name"));
        match (config::env_name(), stored.is_empty()) {
            (Some(_), _) => {}
            (None, true) => println!("No name set: the site is called \"Nadebook\"."),
            (None, false) => println!("Name: {stored}"),
        }
        return Ok(());
    }
    let new = if args[0] == "--clear" { String::new() } else { js::cut(args.join(" ").trim(), 60) };
    crosshair::change_conf(|conf| {
        if new.is_empty() { conf.shift_remove("name"); } else { conf.insert("name".into(), json!(new)); }
    })?;
    println!("{}", if new.is_empty() { "Name removed: the title is \"Nadebook\".".into() } else { format!("Title is now \"Nadebook - {new}\".") });
    Ok(())
}
